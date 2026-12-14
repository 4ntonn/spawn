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

const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getTypedArrayBuffer = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "buffer")!.get!;
const getTypedArrayByteOffset = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteOffset")!.get!;
const getTypedArrayByteLength = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteLength")!.get!;
const getTypedArrayToStringTag = Object.getOwnPropertyDescriptor(TypedArrayPrototype, Symbol.toStringTag)!.get!;

function readIntrinsicUint8View(value: unknown, code: string): Uint8Array {
  assert(
    ArrayBuffer.isView(value) &&
      getTypedArrayToStringTag.call(value) === "Uint8Array",
    code,
    422,
  );
  try {
    const buffer = getTypedArrayBuffer.call(value) as ArrayBufferLike;
    const byteOffset = getTypedArrayByteOffset.call(value) as number;
    const byteLength = getTypedArrayByteLength.call(value) as number;
    return new Uint8Array(buffer, byteOffset, byteLength);
  } catch {
    assert(false, code, 422);
  }
}

export function assertCreatorVideoHeader(
  rawBytes: Uint8Array,
  mime: "video/mp4" | "video/webm",
) {
  const bytes = readIntrinsicUint8View(rawBytes, "CREATOR_CLIP_CONTAINER_INVALID");
  if (mime === "video/mp4") {
    assert(
      bytes.length >= 16 && text(bytes, 4, "ftyp"),
      "CREATOR_CLIP_CONTAINER_INVALID",
      422,
    );
    const size = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    // An ftyp is major brand, minor version, then whole 4-byte compatible
    // brands: a size that is not a multiple of four cuts a brand in half,
    // and the social media inspector already refuses such a box.
    assert(
      size % 4 === 0 &&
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
  const singletonElements = new Set([0x4286, 0x42f7, 0x42f3, 0x4287, 0x4285]);
  const seenSingletonElements = new Set<number>();
  for (let at = 4 + header.width; at < end;) {
    const element = vint(at, true);
    const size = vint(at + element.width);
    const start = at + element.width + size.width;
    assert(start + size.value <= end, "CREATOR_CLIP_CONTAINER_INVALID", 422);
    if (singletonElements.has(element.value)) {
      assert(
        !seenSingletonElements.has(element.value),
        "CREATOR_CLIP_CONTAINER_INVALID",
        422,
      );
      seenSingletonElements.add(element.value);
    }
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
  rawBytes: Uint8Array,
  expected: CreatorObjectDescriptor,
  offset = 0,
): { state: "verified" } | { state: "next"; offset: number } {
  const bytes = readIntrinsicUint8View(rawBytes, "CREATOR_SOURCE_CONTAINER_INVALID");
  assert(
    expected !== null && typeof expected === "object",
    "CREATOR_SOURCE_CONTAINER_INVALID",
    422,
  );
  let expectedBytes: unknown;
  let mimeType: unknown;
  try {
    expectedBytes = expected.bytes;
    mimeType = expected.mime_type;
  } catch {
    assert(false, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  }
  assert(
    typeof expectedBytes === "number" &&
      Number.isSafeInteger(expectedBytes) &&
      expectedBytes > 0 &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < expectedBytes,
    "CREATOR_SOURCE_CONTAINER_INVALID",
    422,
  );
  if (mimeType === "video/mp4" || mimeType === "video/webm") {
    assert(offset === 0, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    assertCreatorVideoHeader(bytes, mimeType);
    return { state: "verified" };
  }
  assert(mimeType === "video/quicktime", "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  assert(expectedBytes - offset >= 8 && bytes.length >= 8, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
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
    size = expectedBytes - offset;
  }
  assert(size >= headerBytes && size <= expectedBytes - offset, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  if (text(bytes, 4, "ftyp")) {
    // Same brand layout as MP4: major, minor, whole compatible brands.
    assert(size % 4 === 0 && size >= headerBytes + 8 && bytes.length >= headerBytes + 8 && text(bytes, headerBytes, "qt  "),
      "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    return { state: "verified" };
  }
  if (text(bytes, 4, "moov") || text(bytes, 4, "mdat")) return { state: "verified" };
  assert(text(bytes, 4, "wide") || text(bytes, 4, "free") || text(bytes, 4, "skip"), "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  assert(offset + size < expectedBytes, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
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
    cancel: (reason?: unknown) => {
      try {
        return Promise.resolve((cancelFn as (r?: unknown) => unknown).call(rawReader, reason)).then(() => undefined);
      } catch (error) {
        return Promise.reject(error);
      }
    },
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
  let expectedBytes: unknown;
  let mimeType: unknown;
  let etag: unknown;
  try {
    expectedBytes = identity.bytes;
    mimeType = identity.mime_type;
    etag = identity.etag;
  } catch {
    assert(false, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
  }
  assert(
    typeof etag === "string" &&
      etag.length > 0 &&
      typeof expectedBytes === "number" &&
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
  let finished = false;
  try {
    for (;;) {
      const part = await reader.read();
      assert(part !== null && typeof part === "object", "CREATOR_SOURCE_CONTAINER_INVALID", 422);
      let done: unknown;
      let rawValue: unknown;
      try {
        done = part.done;
        rawValue = part.value;
      } catch {
        assert(false, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
      }
      if (done) {
        finished = true;
        break;
      }
      const view = readIntrinsicUint8View(rawValue, "CREATOR_SOURCE_CONTAINER_INVALID");
      assert(
        view.byteLength > 0 && view.byteLength <= length - count,
        "CREATOR_SOURCE_CONTAINER_INVALID",
        422,
      );
      bytes.set(view, count);
      count += view.byteLength;
    }
    assert(count === length, "CREATOR_SOURCE_CONTAINER_INVALID", 422);
    return bytes;
  } finally {
    try {
      if (!finished) void reader.cancel().catch(() => undefined);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // best-effort lock cleanup
      }
    }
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
  let expectedBytes: unknown;
  let expectedSha256: unknown;
  try {
    expectedBytes = expected.bytes;
    expectedSha256 = expected.sha256;
  } catch {
    assert(false, "CREATOR_UPLOAD_INTEGRITY_FAILED", 422);
  }
  assert(
    typeof expectedBytes === "number" &&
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
      try {
        reader.releaseLock();
      } catch {
        // best-effort lock cleanup
      }
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        assert(item !== null && typeof item === "object", "CREATOR_UPLOAD_INTEGRITY_FAILED", 422);
        let done: unknown;
        let rawValue: unknown;
        try {
          done = item.done;
          rawValue = item.value;
        } catch {
          assert(false, "CREATOR_UPLOAD_INTEGRITY_FAILED", 422);
        }
        if (done) {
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
        const view = readIntrinsicUint8View(rawValue, "CREATOR_UPLOAD_INTEGRITY_FAILED");
        // A zero-length chunk never grows count, so a source yielding only
        // empty chunks would be forwarded forever without reaching the size
        // cap or the completion digest (readCreatorSourceHeader already
        // refuses empty parts the same way).
        assert(view.byteLength > 0, "CREATOR_UPLOAD_INTEGRITY_FAILED", 422);
        assert(view.byteLength <= expectedBytes - count, "CREATOR_UPLOAD_TOO_LARGE", 413);
        const chunk = new Uint8Array(view.byteLength);
        chunk.set(view);
        count += chunk.byteLength;
        digest.update(chunk);
        controller.enqueue(chunk);
      } catch (error) {
        void reader.cancel(error).catch(() => undefined);
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => undefined);
      release();
    },
  });
  return { stream, complete: () => complete };
}

