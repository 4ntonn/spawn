import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  assertCreatorSourceHeader,
  assertCreatorVideoHeader,
  boundedCreatorStream,
  creatorBytesDigest,
  readCreatorSourceHeader,
  type CreatorObjectIdentity,
  type CreatorObjectStore,
} from "../src/core/creator-media-policy";

function makeMp4Header(): Uint8Array {
  const buf = new Uint8Array(20);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 20);
  buf.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
  buf.set([0x69, 0x73, 0x6f, 0x6d], 8); // isom
  return buf;
}

describe("creator-media-policy guards", () => {
  it("rejects non-Uint8Array buffers and unsupported runtime mime types in assertCreatorVideoHeader", () => {
    expect(() =>
      assertCreatorVideoHeader(null as unknown as Uint8Array, "video/mp4"),
    ).toThrow(DomainError);
    try {
      assertCreatorVideoHeader(null as unknown as Uint8Array, "video/mp4");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("CREATOR_CLIP_CONTAINER_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    const mp4 = makeMp4Header();
    expect(() =>
      assertCreatorVideoHeader(mp4, "audio/wav" as unknown as "video/mp4"),
    ).toThrow(DomainError);
  });

  it("rejects an ftyp box whose size cuts a compatible brand in half", () => {
    // 18 bytes: box header, major brand, minor version, then half a brand.
    const mp4 = makeMp4Header().slice(0, 18);
    new DataView(mp4.buffer).setUint32(0, 18);
    expect(() => assertCreatorVideoHeader(mp4, "video/mp4")).toThrow(DomainError);
    const qt = new Uint8Array(18);
    new DataView(qt.buffer).setUint32(0, 18);
    qt.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
    qt.set([0x71, 0x74, 0x20, 0x20], 8); // "qt  "
    expect(() =>
      assertCreatorSourceHeader(qt, { sha256: creatorBytesDigest(qt), bytes: qt.length, mime_type: "video/quicktime" }),
    ).toThrow(DomainError);
    // Whole-brand sizes still verify.
    expect(() => assertCreatorVideoHeader(makeMp4Header(), "video/mp4")).not.toThrow();
  });

  it("rejects non-zero offset and invalid expected.bytes for mp4/webm in assertCreatorSourceHeader", () => {
    const mp4 = makeMp4Header();
    const sha256 = creatorBytesDigest(mp4);

    expect(
      assertCreatorSourceHeader(mp4, { sha256, bytes: mp4.length, mime_type: "video/mp4" }),
    ).toEqual({ state: "verified" });

    for (const [bytes, offset] of [
      [mp4.length, 8],
      [mp4.length, -1],
      [mp4.length, 0.5],
      [0, 0],
      [Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0],
    ] as const) {
      let caught: unknown;
      try {
        assertCreatorSourceHeader(
          mp4,
          { sha256, bytes, mime_type: "video/mp4" },
          offset,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("CREATOR_SOURCE_CONTAINER_INVALID");
      expect((caught as DomainError).status).toBe(422);
    }

    let nonUint8: unknown;
    try {
      assertCreatorSourceHeader(
        "ftypqt  " as unknown as Uint8Array,
        { sha256, bytes: 64, mime_type: "video/quicktime" },
        0,
      );
    } catch (err) {
      nonUint8 = err;
    }
    expect(nonUint8).toBeInstanceOf(DomainError);
    expect((nonUint8 as DomainError).code).toBe("CREATOR_SOURCE_CONTAINER_INVALID");
  });

  it("rejects invalid offset/bytes before calling storage.read and non-Uint8Array chunks in readCreatorSourceHeader", async () => {
    let readCalls = 0;
    const storage: CreatorObjectStore = {
      head: async () => null,
      putIfAbsent: async () => {},
      prefix: async () => new Uint8Array(),
      read: async () => {
        readCalls++;
        return new ReadableStream({
          start(controller) {
            controller.enqueue("not-bytes" as unknown as Uint8Array);
            controller.close();
          },
        });
      },
    };
    const base: CreatorObjectIdentity = {
      sha256: "a".repeat(64),
      bytes: 128,
      mime_type: "video/quicktime",
      etag: "etag-1",
    };

    for (const [identity, offset] of [
      [base, -8],
      [base, 1.5],
      [base, 128],
      [{ ...base, bytes: 0 }, 0],
      [{ ...base, bytes: Number.POSITIVE_INFINITY }, 0],
    ] as const) {
      await expect(
        readCreatorSourceHeader(storage, "k", identity, offset),
      ).rejects.toMatchObject({
        code: "CREATOR_SOURCE_CONTAINER_INVALID",
        status: 422,
      });
    }
    expect(readCalls).toBe(0);

    await expect(
      readCreatorSourceHeader(storage, "k", base, 0),
    ).rejects.toMatchObject({
      code: "CREATOR_SOURCE_CONTAINER_INVALID",
      status: 422,
    });
    expect(readCalls).toBe(1);
  });

  it("validates expected bytes/sha256 upfront and rejects non-Uint8Array chunks in boundedCreatorStream", async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const validSha = creatorBytesDigest(payload);
    const emptySha = creatorBytesDigest(new Uint8Array(0));

    for (const bad of [
      { bytes: 0, sha256: emptySha },
      { bytes: -1, sha256: validSha },
      { bytes: Number.POSITIVE_INFINITY, sha256: validSha },
      { bytes: Number.NaN, sha256: validSha },
      { bytes: 4, sha256: "not-hex" },
      { bytes: 4, sha256: validSha.toUpperCase() },
    ]) {
      let caught: unknown;
      try {
        boundedCreatorStream(new Blob([payload]).stream(), bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("CREATOR_UPLOAD_INTEGRITY_FAILED");
      expect((caught as DomainError).status).toBe(422);
    }

    const badChunkSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue("bad-chunk" as unknown as Uint8Array);
        controller.close();
      },
    });
    const bounded = boundedCreatorStream(badChunkSource, {
      bytes: payload.length,
      sha256: validSha,
    });
    await expect(new Response(bounded.stream).arrayBuffer()).rejects.toMatchObject({
      code: "CREATOR_UPLOAD_INTEGRITY_FAILED",
      status: 422,
    });
    expect(bounded.complete()).toBe(false);
  });

  it("rejects fake Uint8Array prototypes and ignores spoofed subclass getters/iterators across header and stream checks", async () => {
    const fakeProto = Object.create(Uint8Array.prototype) as Uint8Array;
    expect(() => assertCreatorVideoHeader(fakeProto, "video/mp4")).toThrow(DomainError);
    try {
      assertCreatorVideoHeader(fakeProto, "video/mp4");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("CREATOR_CLIP_CONTAINER_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    expect(() =>
      assertCreatorSourceHeader(fakeProto, {
        sha256: "a".repeat(64),
        bytes: 64,
        mime_type: "video/quicktime",
      }),
    ).toThrow(DomainError);

    class SpoofedUint8 extends Uint8Array {
      override get byteLength(): number {
        return 1;
      }
      override get length(): number {
        return 1;
      }
      override [Symbol.iterator](): ArrayIterator<number> {
        throw new Error("SPOOFED_ITERATOR_CALLED");
      }
    }

    // Oversized SpoofedUint8 in readCreatorSourceHeader must fail with DomainError(422), not RangeError.
    const spoofedOversized = new SpoofedUint8(32);
    const spoofStorage: CreatorObjectStore = {
      head: async () => null,
      putIfAbsent: async () => {},
      prefix: async () => new Uint8Array(),
      read: async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(spoofedOversized);
            controller.close();
          },
        }),
    };
    await expect(
      readCreatorSourceHeader(
        spoofStorage,
        "k",
        { sha256: "a".repeat(64), bytes: 16, mime_type: "video/quicktime", etag: "e1" },
        0,
      ),
    ).rejects.toMatchObject({
      code: "CREATOR_SOURCE_CONTAINER_INVALID",
      status: 422,
    });

    // boundedCreatorStream must use intrinsic byteLength before copying and never invoke subclass [Symbol.iterator].
    const honest = new SpoofedUint8([1, 2, 3, 4]);
    const honestDigest = creatorBytesDigest(new Uint8Array([1, 2, 3, 4]));
    const okStream = boundedCreatorStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(honest);
          controller.close();
        },
      }),
      { bytes: 4, sha256: honestDigest },
    );
    const collected = new Uint8Array(await new Response(okStream.stream).arrayBuffer());
    expect(Array.from(collected)).toEqual([1, 2, 3, 4]);
    expect(okStream.complete()).toBe(true);

    const tooLarge = new SpoofedUint8(10);
    const largeStream = boundedCreatorStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(tooLarge);
          controller.close();
        },
      }),
      { bytes: 4, sha256: honestDigest },
    );
    await expect(new Response(largeStream.stream).arrayBuffer()).rejects.toMatchObject({
      code: "CREATOR_UPLOAD_TOO_LARGE",
      status: 413,
    });
  });

  it("snapshots expected bytes and mime_type once in assertCreatorSourceHeader", () => {
    const qtFtyp = new Uint8Array(16);
    new DataView(qtFtyp.buffer).setUint32(0, 16);
    qtFtyp.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
    qtFtyp.set([0x71, 0x74, 0x20, 0x20], 8); // "qt  "
    let bytesReads = 0;
    let mimeReads = 0;
    const expected = {
      sha256: creatorBytesDigest(qtFtyp),
      get bytes() {
        bytesReads++;
        return bytesReads === 1 ? 32 : 0;
      },
      get mime_type() {
        mimeReads++;
        return (mimeReads === 1 ? "video/quicktime" : "audio/wav") as "video/quicktime";
      },
    };
    expect(assertCreatorSourceHeader(qtFtyp, expected, 0)).toEqual({ state: "verified" });
    expect(bytesReads).toBe(1);
    expect(mimeReads).toBe(1);
  });

  it("does not hang on never-settling reader.cancel and fails closed on null read results", async () => {
    let headerReleased = 0;
    const hangingHeaderStorage: CreatorObjectStore = {
      head: async () => null,
      putIfAbsent: async () => {},
      prefix: async () => new Uint8Array(),
      read: async () =>
        ({
          getReader: () => {
            let calls = 0;
            return {
              read: async () => (calls++ === 0 ? { done: false, value: new Uint8Array(8) } : { done: true, value: undefined }),
              cancel: () => new Promise<void>(() => {}),
              releaseLock: () => {
                headerReleased++;
              },
            };
          },
        }) as unknown as ReadableStream<Uint8Array>,
    };
    const out = await readCreatorSourceHeader(
      hangingHeaderStorage,
      "k",
      { sha256: "a".repeat(64), bytes: 8, mime_type: "video/quicktime", etag: "e1" },
      0,
    );
    expect(out.byteLength).toBe(8);
    expect(headerReleased).toBe(1);

    let nullReadReleased = 0;
    const nullReadStorage: CreatorObjectStore = {
      ...hangingHeaderStorage,
      read: async () =>
        ({
          getReader: () => ({
            read: async () => null as unknown as ReadableStreamReadResult<Uint8Array>,
            cancel: () => new Promise<void>(() => {}),
            releaseLock: () => {
              nullReadReleased++;
            },
          }),
        }) as unknown as ReadableStream<Uint8Array>,
    };
    await expect(
      readCreatorSourceHeader(
        nullReadStorage,
        "k",
        { sha256: "a".repeat(64), bytes: 8, mime_type: "video/quicktime", etag: "e1" },
        0,
      ),
    ).rejects.toMatchObject({
      code: "CREATOR_SOURCE_CONTAINER_INVALID",
      status: 422,
    });
    expect(nullReadReleased).toBe(1);

    let boundedReleased = 0;
    const hangingBounded = boundedCreatorStream(
      {
        getReader: () => ({
          read: async () => null as unknown as ReadableStreamReadResult<Uint8Array>,
          cancel: () => new Promise<void>(() => {}),
          releaseLock: () => {
            boundedReleased++;
          },
        }),
      } as unknown as ReadableStream<Uint8Array>,
      { bytes: 4, sha256: creatorBytesDigest(new Uint8Array([1, 2, 3, 4])) },
    );
    await expect(new Response(hangingBounded.stream).arrayBuffer()).rejects.toMatchObject({
      code: "CREATOR_UPLOAD_INTEGRITY_FAILED",
      status: 422,
    });
    expect(boundedReleased).toBe(1);

    // Real WHATWG ReadableStream: underlying source cancel() is actually invoked before releaseLock().
    let realHeaderCancelled = false;
    const realCancelStorage: CreatorObjectStore = {
      ...hangingHeaderStorage,
      read: async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(64));
          },
          cancel() {
            realHeaderCancelled = true;
          },
        }),
    };
    await expect(
      readCreatorSourceHeader(
        realCancelStorage,
        "k",
        { sha256: "a".repeat(64), bytes: 8, mime_type: "video/quicktime", etag: "e1" },
        0,
      ),
    ).rejects.toMatchObject({
      code: "CREATOR_SOURCE_CONTAINER_INVALID",
      status: 422,
    });
    expect(realHeaderCancelled).toBe(true);

    let realBoundedCancelled = false;
    const realBounded = boundedCreatorStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(16));
        },
        cancel() {
          realBoundedCancelled = true;
        },
      }),
      { bytes: 4, sha256: creatorBytesDigest(new Uint8Array([1, 2, 3, 4])) },
    );
    await expect(new Response(realBounded.stream).arrayBuffer()).rejects.toMatchObject({
      code: "CREATOR_UPLOAD_TOO_LARGE",
      status: 413,
    });
    expect(realBoundedCancelled).toBe(true);
  });
});
