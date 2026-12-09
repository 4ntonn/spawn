import { sha256 } from "@noble/hashes/sha2.js";
import { assert } from "../common";

export interface CreatorObjectDescriptor {
  sha256: string;
  bytes: number;
  mime_type: "video/mp4" | "video/webm" | "video/quicktime" | "audio/wav";
}
export interface CreatorObjectIdentity extends CreatorObjectDescriptor {
  etag: string;
}
export interface CreatorObjectStore {
  head(key: string): Promise<CreatorObjectIdentity | null>;
  putIfAbsent(
    key: string,
    body: ReadableStream<Uint8Array>,
    expected: CreatorObjectDescriptor,
  ): Promise<void>;
  /** Requires exclusive ownership of an immutable key and a durable writer/reference fence. */
  deleteAfterFence?(key: string, expected: CreatorObjectIdentity | null): Promise<void>;
  prefix(key: string, bytes: number): Promise<Uint8Array>;
  read(
    key: string,
    etag: string,
    range?: { offset: number; length: number },
  ): Promise<ReadableStream<Uint8Array>>;
}
export const creatorBytesDigest = (bytes: Uint8Array) =>
  Array.from(sha256(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const text = (bytes: Uint8Array, offset: number, value: string) =>
  [...value].every(
    (char, index) => bytes[offset + index] === char.charCodeAt(0),
  );

export function assertCreatorVideoHeader(
  bytes: Uint8Array,
  mime: "video/mp4" | "video/webm",
) {
  assert(bytes instanceof Uint8Array, "CREATOR_CLIP_CONTAINER_INVALID", 422);
  if (mime === "video/mp4") {
    assert(
      bytes.length >= 16 && text(bytes, 4, "ftyp"),
      "CREATOR_CLIP_CONTAINER_INVALID",
      422,
    );
    const size = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    assert(
      size >= 16 &&
        size <= 4096 &&
        bytes.length >= size &&
        [
          "isom",
          "iso2",
          "iso3",
          "iso4",
          "iso5",
          "iso6",
          "mp41",
          "mp42",
          "avc1",
          "dash",
          "M4V ",
        ].some((brand) => text(bytes, 8, brand)),
      "CREATOR_CLIP_CONTAINER_INVALID",
      422,
    );
    return;
  }
  assert(mime === "video/webm", "CREATOR_CLIP_CONTAINER_INVALID", 422);
  assert(
    bytes.length >= 12 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3,
    "CREATOR_CLIP_CONTAINER_INVALID",
    422,
  );
  const vint = (offset: number, keepMarker = false) => {
    const first = bytes[offset];
    assert(first, "CREATOR_CLIP_CONTAINER_INVALID", 422);
    let width = 1;
    while (width <= 8 && !(first & (1 << (8 - width)))) width++;
    assert(
      width <= (keepMarker ? 4 : 8) && offset + width <= bytes.length,
      "CREATOR_CLIP_CONTAINER_INVALID",
      422,
    );
    let value = keepMarker ? first : first & ((1 << (8 - width)) - 1);
    for (let i = 1; i < width; i++) value = value * 256 + bytes[offset + i];
    assert(Number.isSafeInteger(value), "CREATOR_CLIP_CONTAINER_INVALID", 422);
    return { width, value };
  };
  const header = vint(4);
  const end = 4 + header.width + header.value;
  assert(
    end <= Math.min(bytes.length, 4096),
    "CREATOR_CLIP_CONTAINER_INVALID",
    422,
  );
  let docTypeSeen = false;
  for (let at = 4 + header.width; at < end;) {
    const element = vint(at, true);
    const size = vint(at + element.width);
    const start = at + element.width + size.width;
    assert(start + size.value <= end, "CREATOR_CLIP_CONTAINER_INVALID", 422);
    if (element.value === 0x4282) {
      assert(
        !docTypeSeen && size.value === 4 && text(bytes, start, "webm"),
        "CREATOR_CLIP_CONTAINER_INVALID",
        422,
      );
      docTypeSeen = true;
    }
    at = start + size.value;
  }
  assert(docTypeSeen, "CREATOR_CLIP_CONTAINER_INVALID", 422);
}

export function assertCreatorSourceHeader(
  bytes: Uint8Array,
  expected: CreatorObjectDescriptor,
  offset = 0,
): { state: "verified" } | { state: "next"; offset: number } {
  assert(
    bytes instanceof Uint8Array &&
      expected !== null &&
      typeof expected === "object" &&
      Number.isSafeInteger(expected.bytes) &&
      expected.bytes > 0 &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < expected.bytes,
    "CREATOR_SOURCE_CONTAINER_INVALID",
    422,
  );
  if (expected.mime_type === "video/mp4" || expected.mime_type === "video/webm") {
    assert(offset === 0, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    assertCreatorVideoHeader(bytes, expected.mime_type);
    return { state: "verified" };
  }
  assert(expected.mime_type === "video/quicktime", "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  assert(expected.bytes - offset >= 8 && bytes.length >= 8, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = view.getUint32(0);
  let headerBytes = 8;
  if (size === 1) {
    assert(bytes.length >= 16, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    const extended = view.getBigUint64(8);
    assert(extended <= BigInt(Number.MAX_SAFE_INTEGER), "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    size = Number(extended);
    headerBytes = 16;
  } else if (size === 0) {
    size = expected.bytes - offset;
  }
  assert(size >= headerBytes && size <= expected.bytes - offset, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  if (text(bytes, 4, "ftyp")) {
    assert(size >= headerBytes + 8 && bytes.length >= headerBytes + 8 && text(bytes, headerBytes, "qt  "),
      "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    return { state: "verified" };
  }
  if (text(bytes, 4, "moov") || text(bytes, 4, "mdat")) return { state: "verified" };
  assert(text(bytes, 4, "wide") || text(bytes, 4, "free") || text(bytes, 4, "skip"), "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  assert(offset + size < expected.bytes, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  return { state: "next", offset: offset + size };
}

function acquireStreamReader(
  source: ReadableStream<Uint8Array>,
  code: string,
): {
  read: () => Promise<ReadableStreamReadResult<Uint8Array>>;
  cancel: (reason?: unknown) => Promise<void>;
  releaseLock: () => void;
} {
  assert(source !== null && typeof source === "object", code, 422);
  let getReader: unknown;
  try {
    getReader = (source as { getReader?: unknown }).getReader;
  } catch {
    assert(false, code, 422);
  }
  assert(typeof getReader === "function", code, 422);
  let rawReader: unknown;
  try {
    rawReader = (getReader as () => unknown).call(source);
  } catch {
    assert(false, code, 422);
  }
  assert(rawReader !== null && typeof rawReader === "object", code, 422);
  let readFn: unknown;
  let cancelFn: unknown;
  let releaseLockFn: unknown;
  try {
    readFn = (rawReader as { read?: unknown }).read;
    cancelFn = (rawReader as { cancel?: unknown }).cancel;
    releaseLockFn = (rawReader as { releaseLock?: unknown }).releaseLock;
  } catch {
    assert(false, code, 422);
  }
  assert(
    typeof readFn === "function" &&
      typeof cancelFn === "function" &&
      typeof releaseLockFn === "function",
    code,
    422,
  );
  return {
    read: () => (readFn as () => Promise<ReadableStreamReadResult<Uint8Array>>).call(rawReader),
    cancel: (reason?: unknown) =>
      Promise.resolve().then(() => (cancelFn as (r?: unknown) => unknown).call(rawReader, reason)).then(() => undefined),
    releaseLock: () => {
      (releaseLockFn as () => void).call(rawReader);
    },
  };
}

export async function readCreatorSourceHeader(
  storage: CreatorObjectStore,
  key: string,
  identity: CreatorObjectIdentity,
  offset: number,
) {
  assert(
    typeof key === "string" &&
      key.length > 0 &&
      identity !== null &&
      typeof identity === "object",
    "CREATOR_SOURCE_CONTAINER_INVALID",
    422,
  );
  const expectedBytes = identity.bytes;
  const mimeType = identity.mime_type;
  const etag = identity.etag;
  assert(
    typeof etag === "string" &&
      etag.length > 0 &&
      Number.isSafeInteger(expectedBytes) &&
      expectedBytes > 0 &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < expectedBytes,
    "CREATOR_SOURCE_CONTAINER_INVALID",
    422,
  );
  const length = Math.min(mimeType === "video/quicktime" ? 24 : 4096, expectedBytes - offset);
  assert(length > 0, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  const stream = await storage.read(key, etag, { offset, length });
  const reader = acquireStreamReader(stream, "CREATOR_SOURCE_CONTAINER_INVALID");
  const bytes = new Uint8Array(length);
  let count = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      assert(
        part.value instanceof Uint8Array &&
          part.value.byteLength > 0 &&
          part.value.byteLength <= length - count,
        "CREATOR_SOURCE_CONTAINER_INVALID",
        422,
      );
      bytes.set(part.value, count);
      count += part.value.byteLength;
    }
    assert(count === length, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    return bytes;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function boundedCreatorStream<T extends Pick<CreatorObjectDescriptor, "sha256" | "bytes">>(
  source: ReadableStream<Uint8Array>,
  expected: T,
) {
  assert(
    expected !== null && typeof expected === "object",
    "CREATOR_UPLOAD_INTEGRITY_FAILED",
    422,
  );
  const expectedBytes = expected.bytes;
  const expectedSha256 = expected.sha256;
  assert(
    Number.isSafeInteger(expectedBytes) &&
      expectedBytes > 0 &&
      typeof expectedSha256 === "string" &&
      /^[0-9a-f]{64}$/.test(expectedSha256),
    "CREATOR_UPLOAD_INTEGRITY_FAILED",
    422,
  );
  const reader = acquireStreamReader(source, "CREATOR_UPLOAD_INTEGRITY_FAILED");
  const digest = sha256.create();
  let count = 0;
  let complete = false;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      reader.releaseLock();
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) {
          const actual = Array.from(digest.digest(), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("");
          assert(
            count === expectedBytes && actual === expectedSha256,
            "CREATOR_UPLOAD_INTEGRITY_FAILED",
            422,
          );
          complete = true;
          release();
          controller.close();
          return;
        }
        assert(item.value instanceof Uint8Array, "CREATOR_UPLOAD_INTEGRITY_FAILED", 422);
        const chunk = new Uint8Array(item.value);
        count += chunk.byteLength;
        assert(count <= expectedBytes, "CREATOR_UPLOAD_TOO_LARGE", 413);
        digest.update(chunk);
        controller.enqueue(chunk);
      } catch (error) {
        await reader.cancel(error).catch(() => undefined);
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
  return { stream, complete: () => complete };
}

