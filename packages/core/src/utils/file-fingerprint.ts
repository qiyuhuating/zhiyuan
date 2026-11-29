import type { BigIntStats } from "node:fs";

export function fileFingerprint(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

/** Recent writes can share the same kernel timestamp, even on nanosecond filesystems.
 * Only a verification performed outside the coarse timestamp window may seed a cache.
 */
export function isStableFileFingerprint(info: BigIntStats, now = Date.now()): boolean {
  const modified = info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs;
  return modified <= BigInt(Math.floor(now) - 2000) * 1_000_000n;
}
