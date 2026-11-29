import { createHash } from "node:crypto";
import { fileFingerprint, isStableFileFingerprint } from "../utils/file-fingerprint.js";
import { open, stat, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { measureJsonStructure, numberSourceLines } from "../utils/source-text.js";

const STRIDE = 128;
const BLOCK = 64 * 1024;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 256;
type Index = {
  identity: string;
  offsets: number[];
  stride: number;
  blockHashes: Buffer;
  measurements: { scope: "full_artifact"; lineCount: number; hanCharacters: number; nonWhitespaceCharacters: number; englishWords: number };
  structure?: ReturnType<typeof measureJsonStructure>;
  cost: number;
};
const cache = new Map<string, Index>();
let cacheBytes = 0;

function remember(key: string, index: Index) {
  const old = cache.get(key);
  if (old) { cacheBytes -= old.cost; cache.delete(key); }
  if (index.cost > MAX_CACHE_BYTES) return;
  while (cache.size >= MAX_ENTRIES || cacheBytes + index.cost > MAX_CACHE_BYTES) {
    const first = cache.keys().next().value!;
    cacheBytes -= cache.get(first)!.cost;
    cache.delete(first);
  }
  cache.set(key, index);
  cacheBytes += index.cost;
}

type PageCollector = {
  append(part: Buffer): void;
  finish(): Buffer;
  readonly line: number;
};

function collectPage(startLine: number, endLine: number, initialLine = 1): PageCollector {
  const chunks: Buffer[] = [];
  let line = initialLine, length = 0, tooLarge = false;
  return {
    get line() { return line; },
    append(part) {
      if (line > endLine) return;
      let from = line >= startLine ? 0 : -1, to = part.length;
      for (let i = part.indexOf(10); i !== -1; i = part.indexOf(10, i + 1)) {
        line++;
        if (line === startLine) from = i + 1;
        if (line > endLine) { to = i + 1; break; }
      }
      if (from >= 0 && to > from) {
        length += to - from;
        if (length > MAX_PAGE_BYTES) { tooLarge = true; chunks.length = 0; }
        if (!tooLarge) chunks.push(Buffer.from(part.subarray(from,to)));
      }
    },
    finish() {
      if (tooLarge) throw Object.assign(new Error("Artifact page exceeds 8 MiB. Request fewer lines or split an oversized line."),{code:"ARTIFACT_PAGE_TOO_LARGE"});
      return Buffer.concat(chunks,length);
    },
  };
}

async function readBlock(file: FileHandle, buffer: Buffer, size: number, position: number, conflict: () => never): Promise<Buffer> {
  const length = Math.min(buffer.length,size-position);
  let read = 0;
  while (read < length) {
    const {bytesRead} = await file.read(buffer,read,length-read,position+read);
    if (!bytesRead) return conflict();
    read += bytesRead;
  }
  return buffer.subarray(0,length);
}

async function buildIndex(file: FileHandle, identity: string, size: number, json: boolean, checksum: string, page: PageCollector, conflict: () => never): Promise<Index> {
  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  const offsets = [0];
  // Bound sparse checkpoint storage even for sources consisting entirely of newlines.
  const stride = Math.max(STRIDE, Math.ceil(size / 131072));
  const blocks = Math.ceil(size/BLOCK);
  const blockHashes = blocks*32 <= MAX_CACHE_BYTES/2 ? Buffer.alloc(blocks*32) : Buffer.alloc(0);
  const jsonChunks: string[] = [];
  const measurements = { scope: "full_artifact" as const, lineCount: 0, hanCharacters: 0, nonWhitespaceCharacters: 0, englishWords: 0 };
  // English word regex: [A-Za-z0-9]+(?:'[A-Za-z0-9]+)?.
  // Carry the lexical state across UTF-8 blocks, including a pending apostrophe.
  let wordState = 0;
  const consume = (text: string) => {
    if (json) jsonChunks.push(text);
    measurements.hanCharacters += (text.match(/\p{Script=Han}/gu) ?? []).length;
    for (const _ of text.replace(/\s/gu, "")) measurements.nonWhitespaceCharacters++;
    for (const match of text.matchAll(/[A-Za-z0-9]+|'+|[^A-Za-z0-9']+/g)) {
      const token = match[0];
      if (/[A-Za-z0-9]/.test(token[0])) {
        if (wordState === 0) { measurements.englishWords++; wordState = 1; }
        else if (wordState === 2) wordState = 3;
      } else {
        wordState = token === "'" && wordState === 1 ? 2 : 0;
      }
    }
  };
  const buffer = Buffer.allocUnsafe(BLOCK);
  let position = 0, last = -1;
  while (position < size) {
    const part = await readBlock(file,buffer,size,position,conflict);
    hash.update(part);
    if (blockHashes.length) createHash("sha256").update(part).digest().copy(blockHashes,position/BLOCK*32);
    page.append(part);
    consume(decoder.write(part));
    for (let i = part.indexOf(10); i !== -1; i = part.indexOf(10, i + 1)) {
      measurements.lineCount++;
      if (measurements.lineCount % stride === 0) offsets.push(position + i + 1);
    }
    last = part[part.length - 1];
    position += part.length;
  }
  consume(decoder.end());
  if (size && last !== 10) measurements.lineCount++;
  if ("sha256:" + hash.digest("hex") !== checksum) return conflict();
  const structure = json ? measureJsonStructure(jsonChunks.join("")) : undefined;
  return { identity, offsets, stride, blockHashes, measurements, structure, cost: offsets.length * 16 + blockHashes.length + (structure ? JSON.stringify(structure).length * 2 : 0) + 512 };
}

/** A checksum-verified index is reusable only for the same registered checksum and file identity. */
export async function readIndexedArtifactPage(input: {
  path: string; checksum: string; json: boolean; startLine: number; lineCount: number; conflict: () => never;
}) {
  const { path, checksum, json, startLine, lineCount, conflict } = input;
  const key = JSON.stringify([path, checksum, json]);
  const file = await open(path, "r");
  try {
    const before = await file.stat({ bigint: true });
    const identity = fileFingerprint(before);
    const size = Number(before.size);
    if (!before.isFile() || !Number.isSafeInteger(size)) return conflict();
    if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(lineCount) || lineCount < 1 || !Number.isSafeInteger(startLine + lineCount - 1)) {
      throw Object.assign(new Error("Invalid artifact page range."),{code:"ARTIFACT_LINE_OUT_OF_RANGE"});
    }
    // Keep the digest table bounded; large files retain the same streaming verification
    // path without a warm cache when the block table would exceed the cache budget.
    const stable = isStableFileFingerprint(before);
    let index = stable ? cache.get(key) : undefined;
    const requestedEnd = startLine + lineCount - 1;
    let page: PageCollector;
    if (index?.identity !== identity) {
      page = collectPage(startLine,requestedEnd);
      index = await buildIndex(file,identity,size,json,checksum,page,conflict);
    } else {
      const checkpoint = Math.floor((startLine-1)/index.stride);
      const position = index.offsets[checkpoint];
      if (position === undefined) throw Object.assign(new Error("Requested line is past the artifact end."),{code:"ARTIFACT_LINE_OUT_OF_RANGE"});
      page = collectPage(startLine,requestedEnd,checkpoint*index.stride+1);
      const buffer = Buffer.allocUnsafe(BLOCK);
      for(let block = Math.floor(position/BLOCK)*BLOCK; block<size && page.line<=requestedEnd; block+=BLOCK) {
        const part = await readBlock(file,buffer,size,block,conflict);
        const expected = index.blockHashes.subarray(block/BLOCK*32,block/BLOCK*32+32);
        if (!createHash("sha256").update(part).digest().equals(expected)) return conflict();
        page.append(part.subarray(Math.max(0,position-block)));
      }
    }
    const totalLines = index.measurements.lineCount;
    if (startLine > Math.max(1,totalLines)) throw Object.assign(new Error("Requested line is past the artifact end."),{code:"ARTIFACT_LINE_OUT_OF_RANGE"});
    const endLine = Math.min(totalLines,requestedEnd);
    const after = await file.stat({ bigint: true });
    const current = await stat(path, { bigint: true });
    if (identity !== fileFingerprint(after) || identity !== fileFingerprint(current)) return conflict();
    if (stable && (size===0 || index.blockHashes.length)) remember(key, index);
    return {
      text: numberSourceLines(page.finish().toString("utf8"), startLine),
      endLine, totalLines, measurements: { ...index.measurements },
      structure: index.structure ? { ...index.structure, arrayLengths: { ...index.structure.arrayLengths } } : undefined,
    };
  } finally { await file.close(); }
}
