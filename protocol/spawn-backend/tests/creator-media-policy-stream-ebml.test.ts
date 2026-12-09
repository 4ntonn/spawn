import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  assertCreatorVideoHeader,
  boundedCreatorStream,
  creatorBytesDigest,
  readCreatorSourceHeader,
  type CreatorObjectIdentity,
  type CreatorObjectStore,
} from "../src/core/creator-media-policy";

function makeEbmlHeader(body: number[]): Uint8Array {
  // EBML ID 0x1A45DFA3 + 1-byte VINT size (body.length < 127)
  if (body.length >= 127) throw new Error("body too large for 1-byte VINT");
  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length, ...body]);
}

// Element 0x4282 (DocType) + 1-byte VINT size + ASCII payload
function docTypeElement(value: string): number[] {
  const bytes = [...value].map((ch) => ch.charCodeAt(0));
  return [0x42, 0x82, 0x80 | bytes.length, ...bytes];
}

describe("creator-media-policy stream snapshot, EBML header, and source reader guards", () => {
  it("rejects WebM EBML headers with conflicting duplicate DocType or truncated trailing elements", () => {
    // Valid control: DocType = "webm" followed by DocTypeVersion (0x4287) = 4
    const validWebm = makeEbmlHeader([
      ...docTypeElement("webm"),
      0x42, 0x87, 0x81, 0x04,
    ]);
    expect(() => assertCreatorVideoHeader(validWebm, "video/webm")).not.toThrow();

    // Parser differential: DocType "webm" followed by second DocType "matroska"
    const duplicateDocType = makeEbmlHeader([
      ...docTypeElement("webm"),
      ...docTypeElement("matroska"),
    ]);
    expect(() =>
      assertCreatorVideoHeader(duplicateDocType, "video/webm"),
    ).toThrow(DomainError);
    try {
      assertCreatorVideoHeader(duplicateDocType, "video/webm");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("CREATOR_CLIP_CONTAINER_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    // Truncated trailing element inside EBML header after valid DocType "webm":
    // Element 0x4287 declares 8 bytes (0x88) but only 1 byte remains before header end.
    const truncatedTrailing = makeEbmlHeader([
      ...docTypeElement("webm"),
      0x42, 0x87, 0x88, 0x04,
    ]);
    expect(() =>
      assertCreatorVideoHeader(truncatedTrailing, "video/webm"),
    ).toThrow(DomainError);
  });

  it("snapshots expected bytes and sha256 once in boundedCreatorStream so post-construction mutation cannot bypass integrity", async () => {
    const honest = new Uint8Array([1, 2, 3, 4]);
    const forged = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
    const expected = {
      bytes: honest.length,
      sha256: creatorBytesDigest(honest),
    };

    const bounded = boundedCreatorStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(forged);
          controller.close();
        },
      }),
      expected,
    );

    // Mutate expected descriptor after constructing boundedCreatorStream.
    expected.bytes = forged.length;
    expected.sha256 = creatorBytesDigest(forged);

    await expect(new Response(bounded.stream).arrayBuffer()).rejects.toMatchObject({
      code: "CREATOR_UPLOAD_TOO_LARGE",
      status: 413,
    });
    expect(bounded.complete()).toBe(false);
  });

  it("isolates enqueued chunks from producer buffer mutation and rejects invalid or locked source streams", async () => {
    const shared = new Uint8Array([10, 20, 30, 40]);
    const originalDigest = creatorBytesDigest(shared);
    let enqueueChunk: ((chunk: Uint8Array) => void) | null = null;
    let closeSource: (() => void) | null = null;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        enqueueChunk = (chunk) => controller.enqueue(chunk);
        closeSource = () => controller.close();
      },
    });
    const bounded = boundedCreatorStream(source, {
      bytes: shared.length,
      sha256: originalDigest,
    });
    const reader = bounded.stream.getReader();
    enqueueChunk!(shared);
    const first = await reader.read();
    // Mutate producer's shared buffer immediately after pull/enqueue.
    shared.fill(0xff);
    closeSource!();
    const second = await reader.read();
    expect(second.done).toBe(true);
    expect(bounded.complete()).toBe(true);
    expect(Array.from(first.value!)).toEqual([10, 20, 30, 40]);

    // Locked stream fails with DomainError rather than raw TypeError.
    const locked = new Blob([new Uint8Array([1, 2])]).stream();
    const lock = locked.getReader();
    try {
      expect(() =>
        boundedCreatorStream(locked, {
          bytes: 2,
          sha256: creatorBytesDigest(new Uint8Array([1, 2])),
        }),
      ).toThrow(DomainError);
    } finally {
      lock.releaseLock();
    }

    expect(() =>
      boundedCreatorStream(null as unknown as ReadableStream<Uint8Array>, {
        bytes: 2,
        sha256: creatorBytesDigest(new Uint8Array([1, 2])),
      }),
    ).toThrow(DomainError);
  });

  it("validates key, identity.etag, and returned stream in readCreatorSourceHeader", async () => {
    let readCalls = 0;
    const storage: CreatorObjectStore = {
      head: async () => null,
      putIfAbsent: async () => {},
      prefix: async () => new Uint8Array(),
      read: async () => {
        readCalls++;
        return null as unknown as ReadableStream<Uint8Array>;
      },
    };
    const validIdentity: CreatorObjectIdentity = {
      sha256: "a".repeat(64),
      bytes: 64,
      mime_type: "video/quicktime",
      etag: "etag-1",
    };

    for (const [key, identity] of [
      ["", validIdentity],
      [null as unknown as string, validIdentity],
      ["k", { ...validIdentity, etag: "" }],
      ["k", { ...validIdentity, etag: undefined as unknown as string }],
    ] as const) {
      await expect(
        readCreatorSourceHeader(storage, key, identity, 0),
      ).rejects.toMatchObject({
        code: "CREATOR_SOURCE_CONTAINER_INVALID",
        status: 422,
      });
    }
    expect(readCalls).toBe(0);

    // Non-ReadableStream return from storage.read fails with DomainError, not TypeError.
    await expect(
      readCreatorSourceHeader(storage, "k", validIdentity, 0),
    ).rejects.toMatchObject({
      code: "CREATOR_SOURCE_CONTAINER_INVALID",
      status: 422,
    });
    expect(readCalls).toBe(1);

    // Malformed reader returned by getReader() (e.g. {}) must fail with DomainError, not TypeError.
    const badReaderStorage: CreatorObjectStore = {
      ...storage,
      read: async () =>
        ({ getReader: () => ({}) }) as unknown as ReadableStream<Uint8Array>,
    };
    await expect(
      readCreatorSourceHeader(badReaderStorage, "k", validIdentity, 0),
    ).rejects.toMatchObject({
      code: "CREATOR_SOURCE_CONTAINER_INVALID",
      status: 422,
    });
    expect(() =>
      boundedCreatorStream(
        { getReader: () => ({}) } as unknown as ReadableStream<Uint8Array>,
        {
          bytes: 2,
          sha256: creatorBytesDigest(new Uint8Array([1, 2])),
        },
      ),
    ).toThrow(DomainError);
  });
});
