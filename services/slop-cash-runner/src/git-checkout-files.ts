import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";
import { deflateSync, inflateSync, type Inflate } from "node:zlib";
import { objectHeader, sha256, type GitObjectIdentity as ObjectIdentity } from "./git-object.ts";
import { RunnerError, runnerAssert as assert } from "./runner-contracts.ts";
import { descriptorPath, sameInode, type PreparationGuard } from "./source-stage.ts";

export function gitIndex(tracked: readonly {path: string; mode: string; oid: string}[], maximum: number) {
  // Git v2 entries have 62 fixed bytes and round up to 8 bytes including the path NUL.
  const entries = tracked.map((entry) => ({ ...entry, path: Buffer.from(entry.path) }))
    .sort((a, b) => Buffer.compare(a.path, b.path));
  const sizeOf = (path: Buffer) => Math.ceil((62 + path.length + 1) / 8) * 8;
  const size = entries.reduce((sum, entry) => sum + sizeOf(entry.path), 12);
  assert(size + 20 <= maximum, "SLOP_CASH_ROOT_GIT_INDEX_LIMIT");
  const index = Buffer.alloc(size + 20);
  index.write("DIRC");
  index.writeUInt32BE(2, 4);
  index.writeUInt32BE(entries.length, 8);
  let offset = 12;
  for (const entry of entries) {
    index.writeUInt32BE(Number.parseInt(entry.mode, 8), offset + 24);
    Buffer.from(entry.oid, "hex").copy(index, offset + 40);
    index.writeUInt16BE(Math.min(entry.path.length, 0xfff), offset + 60);
    entry.path.copy(index, offset + 62);
    offset += sizeOf(entry.path);
  }
  createHash("sha1").update(index.subarray(0, size)).digest().copy(index, size);
  return index;
}

export const statOptions = { bigint: true } as const;
export const sameFile = (before: BigIntStats, after: BigIntStats) =>
  sameInode(before, after) && before.mode === after.mode && before.uid === after.uid &&
  before.nlink === after.nlink && before.size === after.size &&
  before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
const hasMode = (stat: BigIntStats, mode: number) =>
  stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o7777n) === BigInt(mode);

export async function exactNames(handle: FileHandle, names: Iterable<string>, signal: PreparationGuard) {
  signal.throwIfAborted();
  const stat = await handle.stat(statOptions);
  assert(stat.isDirectory() && hasMode(stat, 0o500), "SLOP_CASH_ROOT_GIT_LAYOUT");
  const expected = new Set(names);
  const directory = await opendir(descriptorPath(handle));
  for await (const entry of directory) {
    signal.throwIfAborted();
    assert(expected.delete(entry.name), "SLOP_CASH_ROOT_GIT_LAYOUT");
  }
  assert(expected.size === 0, "SLOP_CASH_ROOT_GIT_LAYOUT");
  return stat;
}

export async function readFileBody(handle: FileHandle, stat: BigIntStats, signal: PreparationGuard, error: string) {
  const bytes = Buffer.alloc(Number(stat.size));
  for (let offset = 0; offset < bytes.length;) {
    signal.throwIfAborted();
    const result = await handle.read(bytes, offset, Math.min(bytes.length - offset, 256 * 1024), offset);
    assert(result.bytesRead > 0, error);
    offset += result.bytesRead;
  }
  return bytes;
}

export async function readRegular(path: string, mode: number, maximum: number, signal: PreparationGuard) {
  signal.throwIfAborted();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat(statOptions);
    assert(before.isFile() && before.nlink === 1n && hasMode(before, mode) &&
      before.size <= BigInt(maximum), "SLOP_CASH_ROOT_GIT_FILE");
    const bytes = await readFileBody(handle, before, signal, "SLOP_CASH_ROOT_GIT_FILE");
    assert(sameFile(before, await handle.stat(statOptions)) &&
      sameFile(before, await lstat(path, statOptions)), "SLOP_CASH_ROOT_GIT_FILE");
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readObject(path: string, expected: ObjectIdentity, signal: PreparationGuard): Promise<ObjectIdentity> {
  const header = objectHeader(expected.type, expected.bytes);
  const size = header.length + expected.bytes;
  const compressed = await readRegular(path, 0o400, size + Math.ceil(size / 8) + 1024, signal);
  let inflated: Buffer;
  try {
    // Node exposes the zlib engine with info: true, but its declaration returns Buffer.
    const result = inflateSync(compressed, { info: true, maxOutputLength: size }) as unknown as {
      buffer: Buffer; engine: Pick<Inflate, "bytesWritten">;
    };
    assert(result.engine.bytesWritten === compressed.length, "SLOP_CASH_ROOT_GIT_OBJECT");
    inflated = result.buffer;
  } catch {
    throw new RunnerError("SLOP_CASH_ROOT_GIT_OBJECT");
  }
  const body = inflated.subarray(header.length);
  const oid = createHash("sha1").update(inflated).digest("hex");
  const hash = sha256(body);
  assert(inflated.length === size && inflated.subarray(0, header.length).equals(header) &&
    oid === expected.oid && hash === expected.sha256, "SLOP_CASH_ROOT_GIT_OBJECT");
  return { oid, type: expected.type, bytes: body.length, sha256: hash };
}

export function looseObject(identity: ObjectIdentity, body: Uint8Array) {
  return deflateSync(Buffer.concat([objectHeader(identity.type, identity.bytes), body]));
}
