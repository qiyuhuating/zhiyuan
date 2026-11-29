import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SearchDocument {
  readonly id: string;
  readonly scope: string;
  readonly kind: string;
  readonly source: string;
  readonly title: string;
  readonly body: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

type SearchOptions = { readonly scope: string; readonly kinds?: ReadonlyArray<string>; readonly limit?: number };

export interface SearchHit extends SearchDocument {
  readonly score: number;
}

export interface MarkdownSearchSegment {
  readonly heading: string;
  readonly body: string;
  readonly charStart: number;
  readonly charEnd: number;
}

/**
 * The single lexical retrieval kernel used by story memory, archived materials,
 * and Skill references. Source files remain authoritative; this database is a
 * rebuildable FTS5 projection.
 */
export class LocalSearchIndex {
  private readonly db: DatabaseSync;
  private readonly path: string;

  constructor(path: string) {
    this.path = path === ":memory:" ? path : resolve(path);
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA temp_store = MEMORY");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.initializeSchema();
  }

  /** Skip rebuilding an unchanged projection without taking a write lock. */
  refreshScope(scope: string, revision: string | undefined, build: () => ReadonlyArray<SearchDocument>): void {
    if (revision !== undefined && this.db.prepare(
      "SELECT 1 FROM retrieval_scope_revisions WHERE scope = ? AND revision = ?",
    ).get(scope, revision)) return;
    this.replaceScope(scope, build(), revision);
  }

  /** Reuse hashes of exactly unchanged documents and skip the write transaction on unchanged corpora. */
  refreshDocumentScope(scope: string, documents: ReadonlyArray<SearchDocument>): void {
    const key = JSON.stringify([this.path, scope]);
    const previous = this.path === ":memory:" ? undefined : documentCaches.get(key);
    const normalized = documents.map(document => normalizeDocument(document, scope, previous?.documents.get(document.id)));
    const revision = "documents-v1:" + createHash("sha256").update(JSON.stringify(normalized.map(document => [document.id, document.contentHash]))).digest("hex");
    if (!this.db.prepare("SELECT 1 FROM retrieval_scope_revisions WHERE scope = ? AND revision = ?").get(scope, revision)) {
      this.replaceNormalizedScope(scope, normalized, revision);
    }
    if (this.path !== ":memory:") rememberDocuments(key, normalized);
  }

  replaceScope(scope: string, documents: ReadonlyArray<SearchDocument>, revision?: string): void {
    this.replaceNormalizedScope(scope, documents.map(document => normalizeDocument(document, scope)), revision);
  }

  private replaceNormalizedScope(scope: string, normalized: ReadonlyArray<NormalizedDocument>, revision?: string): void {
    const keepIds = new Set(normalized.map((document) => document.id));
    const upsert = this.db.prepare(`
      INSERT INTO retrieval_documents (
        document_id, scope, kind, source, title, body,
        title_tokens, body_tokens, metadata_json, content_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, document_id) DO UPDATE SET
        kind = excluded.kind,
        source = excluded.source,
        title = excluded.title,
        body = excluded.body,
        title_tokens = excluded.title_tokens,
        body_tokens = excluded.body_tokens,
        metadata_json = excluded.metadata_json,
        content_hash = excluded.content_hash,
        updated_at = datetime('now')
    `);
    const remove = this.db.prepare(
      "DELETE FROM retrieval_documents WHERE scope = ? AND document_id = ?",
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare(
        "SELECT document_id AS id, content_hash AS contentHash FROM retrieval_documents WHERE scope = ?",
      ).all(scope) as unknown as ReadonlyArray<{ readonly id: string; readonly contentHash: string }>;
      const existingHashes = new Map(existing.map((row) => [row.id, row.contentHash]));
      for (const document of normalized) {
        if (existingHashes.get(document.id) === document.contentHash) continue;
        const titleTokens = tokenizeSearchText(document.title).join(" ");
        const bodyTokens = tokenizeSearchText(document.body).join(" ");
        upsert.run(
          document.id,
          document.scope,
          document.kind,
          document.source,
          document.title,
          document.body,
          titleTokens,
          bodyTokens,
          document.metadataJson,
          document.contentHash,
        );
      }
      for (const row of existing) {
        if (!keepIds.has(row.id)) remove.run(scope, row.id);
      }
      if (revision !== undefined) {
        this.db.prepare("INSERT INTO retrieval_scope_revisions(scope, revision) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision").run(scope, revision);
      } else {
        this.db.prepare("DELETE FROM retrieval_scope_revisions WHERE scope = ?").run(scope);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  search(query: string, options: SearchOptions): SearchHit[] {
    const rows = this.searchRows(query, options, `
        d.document_id AS id, d.scope, d.kind, d.source, d.title, d.body,
        d.metadata_json AS metadataJson
    `) as unknown as ReadonlyArray<SearchDocument & { metadataJson: string; rank: number }>;
    return rows.map(row => ({
      id: row.id, scope: row.scope, kind: row.kind, source: row.source,
      title: row.title, body: row.body, metadata: parseMetadata(row.metadataJson), score: -row.rank,
    }));
  }

  /** Callers already holding the source documents need only their ranked identities. */
  searchRanks(query: string, options: SearchOptions): Array<{ id: string; score: number }> {
    const rows = this.searchRows(query, options, "d.document_id AS id") as unknown as ReadonlyArray<{ id: string; rank: number }>;
    return rows.map(row => ({ id: row.id, score: -row.rank }));
  }

  private searchRows(query: string, options: SearchOptions, columns: string) {
    const match = buildMatchQuery(query);
    if (!match) return [];
    const kinds = [...new Set(options.kinds ?? [])];
    const kindFilter = kinds.length > 0
      ? ` AND d.kind IN (${kinds.map(() => "?").join(", ")})`
      : "";
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 24)));
    return this.db.prepare(`
      SELECT ${columns}, bm25(retrieval_documents_fts, 5.0, 1.0) AS rank
      FROM retrieval_documents_fts
      JOIN retrieval_documents d ON d.rowid = retrieval_documents_fts.rowid
      WHERE retrieval_documents_fts MATCH ? AND d.scope = ?${kindFilter}
      ORDER BY rank ASC, d.document_id ASC
      LIMIT ?
    `).all(match, options.scope, ...kinds, limit);
  }

  close(): void {
    this.db.close();
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS retrieval_documents (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        title_tokens TEXT NOT NULL,
        body_tokens TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(scope, document_id)
      );

      CREATE TABLE IF NOT EXISTS retrieval_scope_revisions (
        scope TEXT PRIMARY KEY,
        revision TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS retrieval_revision_ai AFTER INSERT ON retrieval_documents BEGIN
        DELETE FROM retrieval_scope_revisions WHERE scope = new.scope;
      END;
      CREATE TRIGGER IF NOT EXISTS retrieval_revision_ad AFTER DELETE ON retrieval_documents BEGIN
        DELETE FROM retrieval_scope_revisions WHERE scope = old.scope;
      END;
      CREATE TRIGGER IF NOT EXISTS retrieval_revision_au AFTER UPDATE ON retrieval_documents BEGIN
        DELETE FROM retrieval_scope_revisions WHERE scope IN (old.scope, new.scope);
      END;

      CREATE INDEX IF NOT EXISTS idx_retrieval_documents_scope_kind
        ON retrieval_documents(scope, kind);

      CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_documents_fts USING fts5(
        title_tokens,
        body_tokens,
        content='retrieval_documents',
        content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS retrieval_documents_ai AFTER INSERT ON retrieval_documents BEGIN
        INSERT INTO retrieval_documents_fts(rowid, title_tokens, body_tokens)
        VALUES (new.rowid, new.title_tokens, new.body_tokens);
      END;

      CREATE TRIGGER IF NOT EXISTS retrieval_documents_ad AFTER DELETE ON retrieval_documents BEGIN
        INSERT INTO retrieval_documents_fts(retrieval_documents_fts, rowid, title_tokens, body_tokens)
        VALUES ('delete', old.rowid, old.title_tokens, old.body_tokens);
      END;

      CREATE TRIGGER IF NOT EXISTS retrieval_documents_au AFTER UPDATE ON retrieval_documents BEGIN
        INSERT INTO retrieval_documents_fts(retrieval_documents_fts, rowid, title_tokens, body_tokens)
        VALUES ('delete', old.rowid, old.title_tokens, old.body_tokens);
        INSERT INTO retrieval_documents_fts(rowid, title_tokens, body_tokens)
        VALUES (new.rowid, new.title_tokens, new.body_tokens);
      END;
    `);
  }
}

export function splitMarkdownForSearch(markdown: string): MarkdownSearchSegment[] {
  const segments: MarkdownSearchSegment[] = [];
  let heading = "";
  const blockPattern = /(?:^|\n)([^\n](?:[\s\S]*?))(?=\n\s*\n|$)/g;
  for (const match of markdown.matchAll(blockPattern)) {
    const raw = match[1] ?? "";
    const leadingOffset = (match[0]?.length ?? raw.length) - raw.length;
    const charStart = (match.index ?? 0) + leadingOffset;
    const body = raw.trim();
    if (!body) continue;
    const headingMatch = body.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      heading = headingMatch[1]?.trim() ?? heading;
      continue;
    }
    segments.push({
      heading,
      body,
      charStart,
      charEnd: charStart + raw.length,
    });
  }
  return segments;
}

const searchSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

export function tokenizeSearchText(text: string): string[] {
  const normalized = text.normalize("NFKC").toLocaleLowerCase();
  const tokens: string[] = [];
  for (const part of searchSegmenter.segment(normalized)) {
    const token = part.segment.trim();
    if (!part.isWordLike || !token) continue;
    if (/^[\p{Script=Latin}\p{N}_-]+$/u.test(token) && token.length < 2) continue;
    tokens.push(token);
  }
  // ICU can segment short Chinese compounds into individual Han characters.
  // Adjacent Han bigrams preserve those compounds for lexical retrieval; this
  // is tokenizer mechanics, not a semantic intent rule.
  const segmentedTokenCount = tokens.length;
  for (let index = 0; index < segmentedTokenCount - 1; index += 1) {
    const left = tokens[index] ?? "";
    const right = tokens[index + 1] ?? "";
    if (/^\p{Script=Han}$/u.test(left) && /^\p{Script=Han}$/u.test(right)) {
      tokens.push(`${left}${right}`);
    }
  }
  // Match entire letter/number runs before filtering compounds; requiring a
  // separator in the regex retries every suffix of long unbroken prose.
  if (normalized.includes("-") || normalized.includes("_")) {
    for (const [compound] of normalized.matchAll(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu)) {
      if (compound.includes("-") || compound.includes("_")) tokens.push(compound);
    }
  }
  return tokens;
}

function buildMatchQuery(query: string): string {
  const tokens = [...new Set(tokenizeSearchText(query))];
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

type NormalizedDocument = SearchDocument & { metadataJson: string; contentHash: string };
type DocumentCache = { documents: Map<string, NormalizedDocument>; bytes: number };
const documentCaches = new Map<string, DocumentCache>();
const DOCUMENT_CACHE_BYTES = 8 * 1024 * 1024;
let documentCacheBytes = 0;

function rememberDocuments(key: string, documents: ReadonlyArray<NormalizedDocument>) {
  const previous = documentCaches.get(key);
  if (previous) { documentCacheBytes -= previous.bytes; documentCaches.delete(key); }
  let bytes = 0;
  for (const d of documents) bytes += 512 + 2 * (d.id.length + d.scope.length + d.kind.length + d.source.length + d.title.length + d.body.length + d.metadataJson.length);
  if (bytes > DOCUMENT_CACHE_BYTES) return;
  while (documentCaches.size >= 32 || documentCacheBytes + bytes > DOCUMENT_CACHE_BYTES) {
    const oldest = documentCaches.keys().next().value!;
    documentCacheBytes -= documentCaches.get(oldest)!.bytes;
    documentCaches.delete(oldest);
  }
  documentCaches.set(key, { documents: new Map(documents.map(d => [d.id, d])), bytes });
  documentCacheBytes += bytes;
}

function normalizeDocument(document: SearchDocument, scope: string, previous?: NormalizedDocument): NormalizedDocument {
  const metadataJson = JSON.stringify(document.metadata ?? {});
  if (previous && previous.kind === document.kind && previous.source === document.source && previous.title === document.title && previous.body === document.body && previous.metadataJson === metadataJson) return previous;
  // Frame fields rather than concatenating with an ambiguous delimiter.
  const contentHash = createHash("sha256")
    .update(JSON.stringify([document.kind, document.source, document.title, document.body, metadataJson]))
    .digest("hex");
  return { ...document, scope, metadataJson, contentHash };
}

function parseMetadata(value: string): Readonly<Record<string, unknown>> {
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Retrieval metadata must be a JSON object.");
  }
  return parsed as Readonly<Record<string, unknown>>;
}
