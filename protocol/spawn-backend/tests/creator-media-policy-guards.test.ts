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
});
