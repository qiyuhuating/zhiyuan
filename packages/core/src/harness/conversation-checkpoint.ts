import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { z } from "zod";

const schema = z.object({
  version: z.literal(1),
  identity: z.string(),
  count: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  summary: z.string().min(1),
});
export type ConversationCheckpoint = Pick<z.infer<typeof schema>, "count" | "digest" | "summary">;
const MAX_BYTES = 128 * 1024;
const MAX_DECODED_BYTES = 1024 * 1024;
const compress = promisify(gzip);
const decompress = promisify(gunzip);
const compressedSchema = z.object({ version: z.literal(2), gzip: z.string() });

async function decodeCheckpoint(buffer: Buffer): Promise<unknown> {
  try {
    const raw: unknown = JSON.parse(buffer.toString("utf8"));
    const envelope = compressedSchema.safeParse(raw);
    if (!envelope.success) return raw;
    const decoded = await decompress(Buffer.from(envelope.data.gzip, "base64"), {
      maxOutputLength: MAX_DECODED_BYTES,
    });
    return JSON.parse(decoded.toString("utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || code === "Z_DATA_ERROR" || code === "Z_BUF_ERROR" ||
        code === "ERR_BUFFER_TOO_LARGE") return undefined;
    throw error;
  }
}

function checkpointPath(root: string, sessionId: string): string {
  return join(root, ".inkos", "conversation-checkpoints", createHash("sha256").update(sessionId).digest("hex") + ".json");
}

/** Derived cache only; the transcript remains authoritative. */
export class ConversationCheckpointStore {
  private readonly path: string;
  private readonly identity: string;
  constructor(root: string, sessionId: string, identity: string) {
    this.path = checkpointPath(root, sessionId);
    this.identity = identity;
  }
  async load(): Promise<ConversationCheckpoint | undefined> {
    const file = await open(this.path, "r").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!file) return undefined;
    try {
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const result = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!result.bytesRead) break;
        offset += result.bytesRead;
      }
      if (offset > MAX_BYTES) return undefined;
      const parsed = schema.safeParse(await decodeCheckpoint(buffer.subarray(0, offset)));
      if (!parsed.success || parsed.data.identity !== this.identity) return undefined;
      const {count,digest,summary} = parsed.data;
      return {count,digest,summary};
    } finally { await file.close(); }
  }
  async save(checkpoint: ConversationCheckpoint): Promise<boolean> {
    if (checkpoint.summary.length > MAX_DECODED_BYTES) return false;
    let bytes = JSON.stringify({version:1,identity:this.identity,...checkpoint});
    const length = Buffer.byteLength(bytes);
    if (length > MAX_DECODED_BYTES) return false;
    if (length > MAX_BYTES) {
      const compressed = await compress(bytes);
      bytes = JSON.stringify({version:2, gzip:compressed.toString("base64")});
      if (Buffer.byteLength(bytes) > MAX_BYTES) return false;
    }
    await mkdir(dirname(this.path), {recursive:true});
    const tmp = this.path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(tmp, bytes, {encoding:"utf8",flag:"wx"});
      await rename(tmp,this.path);
      return true;
    } finally { await rm(tmp,{force:true}); }
  }
}

export async function removeConversationCheckpoint(root: string, sessionId: string): Promise<void> {
  await rm(checkpointPath(root,sessionId),{force:true});
}
