import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import { loadWorkManifest } from "./work-store.js";
import { readIndexedArtifactPage } from "./artifact-page-index.js";
import { WorkResourceIdSchema } from "./contracts.js";

type ArtifactReadInput = {
  projectRoot: string;
  workId: string;
  artifactId: string;
  revisionId?: string;
};

async function resolveArtifactRevision(input: ArtifactReadInput) {
  const workId = WorkResourceIdSchema.parse(input.workId);
  const work = await loadWorkManifest(input.projectRoot, workId);
  const artifact = work.artifacts.find(item => item.id === input.artifactId);
  const revision = artifact?.revisions.find(item => item.id === (input.revisionId ?? artifact.currentRevisionId));
  const fail = (code: string, message: string): never => {
    throw Object.assign(new Error(message), { code, recovery: {
      action: "workspace__inspect_work", parameters: { workId },
      reason: "Select a registered artifact and revision from the current inventory; do not guess a file path.",
    } });
  };
  if (!artifact || !revision) return fail("ARTIFACT_NOT_FOUND", "The requested artifact revision is not registered.");
  const root = await realpath(join(input.projectRoot, "works", workId));
  let path: string;
  try { path = await realpath(join(root, revision.snapshotPath ?? revision.path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fail("ARTIFACT_SNAPSHOT_UNAVAILABLE", "The registered revision has no readable snapshot.");
    throw error;
  }
  const child = relative(root, path);
  if (child === ".." || child.startsWith(".."+sep) || isAbsolute(child)) return fail("ARTIFACT_PATH_OUTSIDE_WORK", "The revision resolves outside its Work.");
  return { work, artifact, revision, path, fail };
}

/** Read the selected registered revision; never substitute the newest candidate. */
export async function readArtifactRevision(input: ArtifactReadInput) {
  const { work, artifact, revision, path, fail } = await resolveArtifactRevision(input);
  const bytes = await readFile(path);
  if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== revision.checksum) {
    return fail("ARTIFACT_REVISION_CONFLICT", "The stored bytes do not match the registered revision.");
  }
  return { work, artifact, revision, bytes };
}

/** Verify a registered revision with bounded memory, including binary artifacts. */
export async function verifyArtifactRevision(input: ArtifactReadInput & {signal?:AbortSignal}): Promise<void> {
  const {revision,path,fail}=await resolveArtifactRevision(input);
  const digest=createHash("sha256");
  for await (const chunk of createReadStream(path,{signal:input.signal})) digest.update(chunk);
  if ("sha256:"+digest.digest("hex")!==revision.checksum)
    fail("ARTIFACT_REVISION_CONFLICT","The stored bytes do not match the registered revision.");
}

/** Hash the exact revision while retaining at most a bounded evidence prefix. */
export async function readVerifiedArtifactExcerpt(input: ArtifactReadInput & {signal?:AbortSignal;maxBytes:number}) {
  const {revision,path,fail}=await resolveArtifactRevision(input);
  const text=revision.contentType.startsWith("text/")||["application/json","application/yaml"].includes(revision.contentType);
  const digest=createHash("sha256"), chunks:Buffer[]=[];
  let retained=0,total=0;
  const limit=Math.min(65536,Math.max(0,input.maxBytes));
  for await (const chunk of createReadStream(path,{signal:input.signal})) {
    digest.update(chunk);total+=chunk.length;
    if(text&&retained<limit) {
      const prefix=Buffer.from(chunk.subarray(0,limit-retained));chunks.push(prefix);retained+=prefix.length;
    }
  }
  if("sha256:"+digest.digest("hex")!==revision.checksum) fail("ARTIFACT_REVISION_CONFLICT","The stored bytes do not match the registered revision.");
  return {text:Buffer.concat(chunks,retained).toString("utf8"),truncated:retained<total,path:revision.path};
}

/** Read a bounded text page from a registered, verified revision. */
export async function readArtifactRevisionPage(input: ArtifactReadInput & { startLine: number; lineCount: number }) {
  const { artifact, revision, path, fail } = await resolveArtifactRevision(input);
  if (!revision.contentType.startsWith("text/") && !["application/json", "application/yaml"].includes(revision.contentType)) {
    throw Object.assign(new Error("Use the artifact viewer for this binary revision."), { code: "ARTIFACT_NOT_TEXT" });
  }
  const page = await readIndexedArtifactPage({ path, checksum: revision.checksum, json: revision.contentType === "application/json", startLine: input.startLine, lineCount: input.lineCount, conflict: () => fail("ARTIFACT_REVISION_CONFLICT", "The stored bytes do not match the registered revision.") });
  return { artifact, revision, ...page };
}
