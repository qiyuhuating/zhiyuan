import { readNativeMarkdownSegments } from "../retrieval/native-story-search.js";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { safeChildPath } from "../utils/path-safety.js";
import { toPosixPath } from "../utils/posix-path.js";
import { FingerprintFileCache } from "../utils/fingerprint-file-cache.js";
import { fileFingerprint, isStableFileFingerprint } from "../utils/file-fingerprint.js";
import { MaterialAssetSchema, type MaterialAsset, type MaterialPurpose } from "./ingest.js";
import {
  LocalSearchIndex,
  splitMarkdownForSearch,
  type SearchDocument,
  type MarkdownSearchSegment,
} from "../retrieval/local-search.js";

export interface RetrieveMaterialsInput {
  readonly query: string;
  readonly purpose?: MaterialPurpose;
  readonly limit?: number;
}

export interface RetrievedMaterial {
  readonly id: string;
  readonly title: string;
  readonly kind: MaterialAsset["kind"];
  readonly purpose: MaterialPurpose;
  readonly source: string;
  readonly markdownPath: string;
  readonly score: number;
  readonly excerpt: string;
  readonly charStart: number;
  readonly charEnd: number;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 12;
const MATERIAL_SCOPE = "archived-materials";
const materialSegments = new FingerprintFileCache(splitMarkdownForSearch,256,8*1024*1024,process.env.ZHIYUAN_NATIVE_MARKDOWN==="1"?readNativeMarkdownSegments:undefined);
const materialMetadata = new FingerprintFileCache(text => MaterialAssetSchema.parse(JSON.parse(text)), 256, 1024 * 1024);

type MaterialSource = { asset: MaterialAsset; segments: ReadonlyArray<MarkdownSearchSegment> };
type Identity = [string, string, string];
type MaterialVersion = { identity: Identity; count: number; fingerprint?: string };
type Projection = { revision: string; versions: Map<string, MaterialVersion> };
type AssetEntry = { value: MaterialAsset; revision?: string };
const projections = new Map<string, Projection>();
const projectionRevision = (versions: Iterable<MaterialVersion>) =>
  JSON.stringify(["material-projection-v1", Array.from(versions, version => version.identity)]);

function readProjection(index: LocalSearchIndex): Projection | undefined {
  const stored = index.readSourceProjection(MATERIAL_SCOPE);
  if (!stored) return;
  let entries: unknown;
  try { entries = JSON.parse(stored.payload); } catch { return; }
  if (!Array.isArray(entries) || entries.length > 4096) return;
  const versions = new Map<string, MaterialVersion>();
  let total = 0;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || versions.has(entry[0])) return;
    const version = entry[1];
    if (!version || !Array.isArray(version.identity) || version.identity.length !== 3
      || !version.identity.every((part: unknown) => typeof part === "string")
      || !Number.isSafeInteger(version.count) || version.count < 0
      || (version.fingerprint !== undefined && typeof version.fingerprint !== "string")) return;
    total += version.count;
    if (total > 200000) return;
    versions.set(entry[0], version as MaterialVersion);
  }
  if (projectionRevision(versions.values()) !== stored.revision) return;
  return { revision: stored.revision, versions };
}

async function scanMaterials(projectRoot: string, assets: readonly AssetEntry[], previous?: Projection) {
  const sources: MaterialSource[] = [];
  const versions = new Map<string, MaterialVersion>();
  let stable = true;
  let reused = false;
  for (let offset = 0; offset < assets.length; offset += 8) {
    const batch = await Promise.all(assets.slice(offset, offset + 8).map(async ({ value: asset, revision: metadataRevision }) => {
      const path = safeChildPath(projectRoot, asset.markdownPath);
      const old = previous?.versions.get(asset.id);
      if (metadataRevision !== undefined && old?.fingerprint
        && old.identity[0] === metadataRevision && old.identity[1] === asset.markdownPath) {
        const info = await stat(path, { bigint: true });
        if (info.ino && isStableFileFingerprint(info) && fileFingerprint(info) === old.fingerprint) {
          return { asset, version: old };
        }
      }
      const { value: segments, revision: markdownRevision, fingerprint } = await materialSegments.readVersioned(path);
      const version: MaterialVersion | undefined = metadataRevision !== undefined && markdownRevision !== undefined
        ? { identity: [metadataRevision, asset.markdownPath, markdownRevision], count: segments.length, fingerprint }
        : undefined;
      return { asset, segments, version };
    }));
    for (const { asset, segments, version } of batch) {
      if (segments !== undefined) sources.push({ asset, segments });
      else reused = true;
      if (!version || versions.has(asset.id)) stable = false;
      else versions.set(asset.id, version);
    }
  }
  return { sources, versions, reused, revision: stable ? projectionRevision(versions.values()) : undefined };
}

export async function retrieveMaterials(
  projectRoot: string,
  input: RetrieveMaterialsInput,
): Promise<RetrievedMaterial[]> {
  const assets = await listMaterialAssets(projectRoot);
  const dbPath = resolve(projectRoot, ".inkos", "retrieval.db");
  const searchIndex = new LocalSearchIndex(dbPath);
  try {
    const previous = projections.get(dbPath) ?? readProjection(searchIndex);
    let scan = await scanMaterials(projectRoot, assets, previous);
    let { revision, versions, sources } = scan;
    let applied = revision !== undefined && searchIndex.hasScopeRevision(MATERIAL_SCOPE, revision);
    if (!applied && revision !== undefined && previous && previous.revision !== revision) {
      const changed = sources.filter(({ asset }) => JSON.stringify(previous.versions.get(asset.id)?.identity) !== JSON.stringify(versions.get(asset.id)?.identity));
      const removed: string[] = [];
      for (const [id, before] of previous.versions) {
        for (let index = versions.get(id)?.count ?? 0; index < before.count; index++) {
          removed.push(`material:${id}:${index}`);
        }
      }
      applied = searchIndex.applyDocumentDelta(MATERIAL_SCOPE, previous.revision, revision, buildMaterialDocuments(changed), removed);
    }
    if (!applied) {
      // If the persisted base was lost or any source is unstable, reconstruct
      // every document rather than applying a partial scan to the wrong base.
      if (scan.reused) {
        scan = await scanMaterials(projectRoot, assets);
        ({ revision, versions, sources } = scan);
      }
      searchIndex.refreshScope(MATERIAL_SCOPE, revision, () => buildMaterialDocuments(sources));
    }
    projections.delete(dbPath);
    if (revision !== undefined && versions.size <= 4096) {
      const changed = previous?.revision !== revision || previous.versions.size !== versions.size
        || [...versions].some(([id, version]) => previous.versions.get(id)?.fingerprint !== version.fingerprint);
      if (changed) searchIndex.saveSourceProjection(MATERIAL_SCOPE, revision, JSON.stringify([...versions]));
      if (projections.size >= 8) projections.delete(projections.keys().next().value!);
      projections.set(dbPath, { revision, versions });
    }
    const limit = normalizeLimit(input.limit);
    const ranked = searchIndex.search(input.query, {
      scope: MATERIAL_SCOPE,
      kinds: input.purpose ? [`material:${input.purpose}`] : undefined,
      limit: Math.min(MAX_LIMIT * 4, limit * 4),
    }).map((hit) => materialFromHit(hit.metadata, hit.score, hit.body));
    const seen = new Set<string>();
    return ranked.filter((result) => {
      if (seen.has(result.id)) return false;
      seen.add(result.id);
      return true;
    }).slice(0, limit);
  } finally {
    searchIndex.close();
  }
}

function buildMaterialDocuments(sources: ReadonlyArray<MaterialSource>): SearchDocument[] {
  const documents: SearchDocument[] = [];
  for (const { asset, segments } of sources) {
    const normalizedPath = toPosixPath(asset.markdownPath);
    segments.forEach((segment, index) => {
      documents.push({
        id: `material:${asset.id}:${index}`,
        scope: MATERIAL_SCOPE,
        kind: `material:${asset.purpose}`,
        source: `${normalizedPath}:${segment.charStart}-${segment.charEnd}`,
        title: [asset.title, segment.heading].filter(Boolean).join(" · "),
        body: segment.body,
        metadata: {
          assetId: asset.id,
          assetTitle: asset.title,
          assetKind: asset.kind,
          purpose: asset.purpose,
          source: asset.source,
          markdownPath: normalizedPath,
          charStart: segment.charStart,
          charEnd: segment.charEnd,
        },
      });
    });
  }
  return documents;
}

async function listMaterialAssets(projectRoot: string): Promise<Array<{ value: MaterialAsset; revision?: string }>> {
  const materialsDir = join(projectRoot, ".inkos", "materials");
  let entries: string[] = [];
  try {
    entries = await readdir(materialsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const assets: Array<{ value: MaterialAsset; revision?: string }> = [];
  const manifests = entries.filter(entry => entry.endsWith(".json")).sort();
  for (let offset = 0; offset < manifests.length; offset += 8) {
    assets.push(...await Promise.all(manifests.slice(offset, offset + 8).map(entry =>
      materialMetadata.readVersioned(join(materialsDir, entry))
    )));
  }
  return assets;
}

function normalizeLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit ?? DEFAULT_LIMIT)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit ?? DEFAULT_LIMIT)));
}

function materialFromHit(
  metadata: Readonly<Record<string, unknown>> | undefined,
  score: number,
  excerpt: string,
): RetrievedMaterial {
  const value = metadata ?? {};
  return {
    id: String(value.assetId ?? ""),
    title: String(value.assetTitle ?? ""),
    kind: String(value.assetKind ?? "text") as MaterialAsset["kind"],
    purpose: String(value.purpose ?? "general") as MaterialPurpose,
    source: String(value.source ?? ""),
    markdownPath: String(value.markdownPath ?? ""),
    score,
    excerpt,
    charStart: Number(value.charStart ?? 0),
    charEnd: Number(value.charEnd ?? excerpt.length),
  };
}