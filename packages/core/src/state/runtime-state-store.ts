import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
  StateManifestSchema,
  type RuntimeStateDelta,
  type HookRecord,
} from "../models/runtime-state.js";
import { renderChapterSummariesProjection, renderCurrentStateProjection, renderHooksProjection } from "./state-projections.js";
import { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "./state-reducer.js";
import { validateParsedRuntimeState, validateRuntimeState } from "./state-validator.js";
import { arbitrateRuntimeStateDeltaHooks } from "../utils/hook-arbiter.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { FingerprintFileCache } from "../utils/fingerprint-file-cache.js";
import { readNativeContextFiles } from "../retrieval/native-story-search.js";

export interface RuntimeStateArtifacts {
  readonly snapshot: RuntimeStateSnapshot;
  readonly resolvedDelta: RuntimeStateDelta;
  readonly currentStateMarkdown: string;
  readonly hooksMarkdown: string;
  readonly chapterSummariesMarkdown: string;
}

export async function createInitialRuntimeState(input: {
  readonly bookDir: string;
  readonly language: "zh" | "en";
  readonly hooks?: ReadonlyArray<HookRecord>;
}): Promise<RuntimeStateSnapshot> {
  const snapshot: RuntimeStateSnapshot = {
    manifest: StateManifestSchema.parse({
      schemaVersion: 2,
      language: input.language,
      lastAppliedChapter: 0,
      projectionVersion: 1,
    }),
    currentState: CurrentStateStateSchema.parse({ chapter: 0, facts: [] }),
    hooks: HooksStateSchema.parse({ hooks: input.hooks ?? [] }),
    chapterSummaries: ChapterSummariesStateSchema.parse({ rows: [] }),
  };
  await saveRuntimeStateSnapshot(input.bookDir, snapshot);
  return snapshot;
}

export async function loadRuntimeStateSnapshot(bookDir: string): Promise<RuntimeStateSnapshot> {
  const stateDir = join(bookDir, "story", "state");

  const [manifest, currentState, hooks, chapterSummaries] = await Promise.all([
    readJson(join(stateDir, "manifest.json"), StateManifestSchema),
    readJson(join(stateDir, "current_state.json"), CurrentStateStateSchema),
    readJson(join(stateDir, "hooks.json"), HooksStateSchema),
    readJson(join(stateDir, "chapter_summaries.json"), ChapterSummariesStateSchema),
  ]);

  const snapshot = {
    manifest,
    currentState,
    hooks,
    chapterSummaries,
  };

  return validateLoadedSnapshot(snapshot, "persisted runtime state", true);
}

// Read-only context consumers may share these parsed sources. Mutation paths
// continue to use loadRuntimeStateSnapshot and receive independent objects.
function freezeJson<T>(value:T):T {
  if(value!==null&&typeof value==="object"){
    for(const child of Object.values(value))freezeJson(child);
    Object.freeze(value);
  }
  return value;
}
const contextManifest=new FingerprintFileCache(text=>freezeJson(StateManifestSchema.parse(JSON.parse(text))),16,256*1024);
const contextCurrent=new FingerprintFileCache(text=>freezeJson(CurrentStateStateSchema.parse(JSON.parse(text))),16,4*1024*1024);
const contextHooks=new FingerprintFileCache(text=>freezeJson(HooksStateSchema.parse(JSON.parse(text))),16,1024*1024);
const contextSummaries=new FingerprintFileCache(text=>freezeJson(ChapterSummariesStateSchema.parse(JSON.parse(text))),16,4*1024*1024);
const contextVolumes=new FingerprintFileCache(text=>text,16,1024*1024);
const contextVolumeBySnapshot=new WeakMap<object,{bookDir:string;markdown:string}>();
const contextSnapshots=new WeakSet<object>();
const validatedContexts=new WeakMap<object,RuntimeStateSnapshot>();
export function isReadOnlyContextSnapshot(value:object):boolean{return contextSnapshots.has(value);}
export function getReadOnlyContextVolume(value:object,bookDir:string):string|undefined{
  const entry=contextVolumeBySnapshot.get(value);
  return entry?.bookDir===resolve(bookDir)?entry.markdown:undefined;
}
async function readContextVolume(bookDir:string):Promise<string>{
  try{return await contextVolumes.read(join(bookDir,"story","volume_summaries.md"));}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return "";throw error;}
}

// Native metadata and Node metadata have separate cache identities.
let nativeContext: {bookDir:string;fingerprints:(string|undefined)[];digests:(string|undefined)[];snapshot:RuntimeStateSnapshot;markdown:string}|undefined;
async function loadNativeContext(bookDir:string):Promise<RuntimeStateSnapshot|undefined>{
  const key=resolve(bookDir);
  const old=nativeContext?.bookDir===key?nativeContext:undefined;
  const stateDir=join(key,"story","state");
  const paths=[join(stateDir,"manifest.json"),join(stateDir,"current_state.json"),join(stateDir,"hooks.json"),join(stateDir,"chapter_summaries.json"),join(key,"story","volume_summaries.md")];
  const pending=readNativeContextFiles(paths.map((path,i)=>({path,known:old?.fingerprints[i],optional:i===4})));
  if(!pending)return undefined;
  const files=await pending;
  if(!files||files.length!==5)return undefined;
  if(files.every(f=>f.text===undefined)&&old)return old.snapshot;
  const digests=files.slice(0,4).map((file,i)=>file.text===undefined?old?.digests[i]:createHash("sha256").update(file.text).digest("hex"));
  const decode=<T>(i:number,schema:{parse(value:unknown):T},prior:T|undefined):T=>{
    const raw=files[i]!.text;
    if(raw!==undefined){
      if(prior!==undefined&&old?.digests[i]===digests[i])return prior;
      return freezeJson(schema.parse(JSON.parse(raw)));
    }
    if(prior!==undefined)return prior;
    throw new Error("Missing native context source");
  };
  const snapshot=validateLoadedSnapshot({
    manifest:decode(0,StateManifestSchema,old?.snapshot.manifest),
    currentState:decode(1,CurrentStateStateSchema,old?.snapshot.currentState),
    hooks:decode(2,HooksStateSchema,old?.snapshot.hooks),
    chapterSummaries:decode(3,ChapterSummariesStateSchema,old?.snapshot.chapterSummaries),
  },"persisted runtime state",true);
  const markdown=files[4]!.text??old?.markdown;
  if(markdown===undefined)throw new Error("Missing native volume source");
  Object.freeze(snapshot);
  contextSnapshots.add(snapshot);
  contextVolumeBySnapshot.set(snapshot,{bookDir:key,markdown});
  nativeContext={bookDir:key,fingerprints:files.map(f=>f.fingerprint),digests,snapshot,markdown};
  return snapshot;
}

export async function loadRuntimeStateSnapshotForContext(bookDir:string):Promise<RuntimeStateSnapshot>{
  if(process.env.ZHIYUAN_NATIVE_CONTEXT==="1"){
    const snapshot=await loadNativeContext(bookDir);
    if(snapshot)return snapshot;
  }
  const stateDir=join(bookDir,"story","state");
  const [manifest,currentState,hooks,chapterSummaries,markdown]=await Promise.all([
    contextManifest.read(join(stateDir,"manifest.json")),
    contextCurrent.read(join(stateDir,"current_state.json")),
    contextHooks.read(join(stateDir,"hooks.json")),
    contextSummaries.read(join(stateDir,"chapter_summaries.json")),
    readContextVolume(bookDir),
  ]);
  const previous=validatedContexts.get(chapterSummaries);
  if(previous?.manifest===manifest&&previous.currentState===currentState&&previous.hooks===hooks&&getReadOnlyContextVolume(previous,bookDir)===markdown)return previous;
  const snapshot=validateLoadedSnapshot({manifest,currentState,hooks,chapterSummaries},"persisted runtime state",true);
  Object.freeze(snapshot);
  contextSnapshots.add(snapshot);
  contextVolumeBySnapshot.set(snapshot,{bookDir:resolve(bookDir),markdown});
  validatedContexts.set(chapterSummaries,snapshot);
  return snapshot;
}

export async function loadRuntimeStateSnapshotAtChapter(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly language: "zh" | "en";
}): Promise<RuntimeStateSnapshot> {
  const snapshotDir = join(
    params.bookDir,
    "story",
    "snapshots",
    String(params.chapterNumber),
  );
  const stateDir = join(snapshotDir, "state");
  const [manifest, currentState, hooks, chapterSummaries] = await Promise.all([
    readJsonOrNull(join(stateDir, "manifest.json"), StateManifestSchema),
    readJsonOrNull(join(stateDir, "current_state.json"), CurrentStateStateSchema),
    readJsonOrNull(join(stateDir, "hooks.json"), HooksStateSchema),
    readJsonOrNull(join(stateDir, "chapter_summaries.json"), ChapterSummariesStateSchema),
  ]);

  if (manifest && currentState && hooks && chapterSummaries) {
    return validateLoadedSnapshot(
      { manifest, currentState, hooks, chapterSummaries },
      `runtime snapshot at chapter ${params.chapterNumber}`,
      true,
    );
  }

  throw new Error(`Structured runtime snapshot is incomplete at chapter ${params.chapterNumber}`);
}

export async function buildRuntimeStateArtifacts(params: {
  readonly bookDir: string;
  readonly delta: RuntimeStateDelta;
  readonly language: "zh" | "en";
  readonly allowReapply?: boolean;
  readonly allowNewHooks?: boolean;
}): Promise<RuntimeStateArtifacts> {
  const snapshot = await loadRuntimeStateSnapshot(params.bookDir);
  return buildRuntimeStateArtifactsFromSnapshot({
    snapshot,
    delta: params.delta,
    language: params.language,
    allowReapply: params.allowReapply,
    allowNewHooks: params.allowNewHooks,
  });
}

export function buildRuntimeStateArtifactsFromSnapshot(params: {
  readonly snapshot: RuntimeStateSnapshot;
  readonly delta: RuntimeStateDelta;
  readonly language: "zh" | "en";
  readonly allowReapply?: boolean;
  readonly allowNewHooks?: boolean;
}): RuntimeStateArtifacts {
  const { resolvedDelta } = arbitrateRuntimeStateDeltaHooks({
    hooks: params.snapshot.hooks.hooks,
    delta: params.delta,
    allowNewHooks: params.allowNewHooks,
  });
  const next = applyRuntimeStateDelta({
    snapshot: params.snapshot,
    delta: resolvedDelta,
    allowReapply: params.allowReapply,
  });

  return {
    snapshot: next,
    resolvedDelta,
    currentStateMarkdown: renderCurrentStateProjection(next.currentState, params.language),
    hooksMarkdown: renderHooksProjection(next.hooks, params.language),
    chapterSummariesMarkdown: renderChapterSummariesProjection(next.chapterSummaries, params.language),
  };
}

function validateLoadedSnapshot(
  snapshot: RuntimeStateSnapshot,
  label: string,
  alreadyParsed = false,
): RuntimeStateSnapshot {
  const issues = alreadyParsed ? validateParsedRuntimeState(snapshot) : validateRuntimeState(snapshot);
  if (issues.length > 0) {
    const summary = issues
      .map((issue) => `${issue.code}${issue.path ? `@${issue.path}` : ""}`)
      .join(", ");
    throw new Error(`Invalid ${label}: ${summary}`);
  }
  return snapshot;
}

export async function saveRuntimeStateSnapshot(
  bookDir: string,
  snapshot: RuntimeStateSnapshot,
): Promise<void> {
  const parsed = validateLoadedSnapshot(snapshot, "runtime state save");
  const language = parsed.manifest.language;
  await commitAtomicFileSet({
    rootDir: bookDir,
    writes: [
      { relativePath: join("story", "state", "manifest.json"), content: `${JSON.stringify(parsed.manifest, null, 2)}\n` },
      { relativePath: join("story", "state", "current_state.json"), content: `${JSON.stringify(parsed.currentState, null, 2)}\n` },
      { relativePath: join("story", "state", "hooks.json"), content: `${JSON.stringify(parsed.hooks, null, 2)}\n` },
      { relativePath: join("story", "state", "chapter_summaries.json"), content: `${JSON.stringify(parsed.chapterSummaries, null, 2)}\n` },
      { relativePath: join("story", "current_state.md"), content: renderCurrentStateProjection(parsed.currentState, language) },
      { relativePath: join("story", "pending_hooks.md"), content: renderHooksProjection(parsed.hooks, language) },
      { relativePath: join("story", "chapter_summaries.md"), content: renderChapterSummariesProjection(parsed.chapterSummaries, language) },
    ],
  });
}

async function readJson<T>(
  path: string,
  schema: { parse(value: unknown): T },
): Promise<T> {
  const raw = await readFile(path, "utf-8");
  return schema.parse(JSON.parse(raw));
}

async function readJsonOrNull<T>(
  path: string,
  schema: { parse(value: unknown): T },
): Promise<T | null> {
  try {
    return await readJson(path, schema);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}