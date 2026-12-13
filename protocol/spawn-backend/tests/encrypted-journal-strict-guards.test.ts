import { describe, expect, it } from "vitest";
import {
  EncryptedRoomMemory,
  type EncryptedMemoryRecord,
  type MemoryScope,
  type PrivateBlobStore,
  type ScopedMemoryKeys,
} from "../src/backroom-privacy/encrypted-journal";

function strictCanonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(strictCanonical).join(",")}]`;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("invalid_canonical_value");
  }
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${strictCanonical(rec[k])}`)
    .join(",")}}`;
}

const SCOPE: MemoryScope = {
  room: { owner_id: "owner-1", project_id: "proj-1", room_id: "room-1" },
  audience: { kind: "shared" },
  checkpoint: {
    roomId: "room-1",
    uniqueAddress: "addr-1",
    stateCommitment: "a".repeat(64),
    revision: "1",
  },
  content_commitment: "b".repeat(64),
};

function makeFixture(
  keyFn: ScopedMemoryKeys["resolve"],
  blobMap = new Map<string, { bytes: Uint8Array; version: string; etag: string }>(),
) {
  let blobReads = 0;
  let codecCalls = 0;
  const blobs: PrivateBlobStore = {
    async put(key, ciphertext) {
      const entry = { bytes: new Uint8Array(ciphertext), version: "v1", etag: "e1" };
      blobMap.set(key, entry);
      return { key, version: entry.version, etag: entry.etag };
    },
    async get(object) {
      blobReads++;
      const entry = blobMap.get(object.key);
      if (!entry) throw new Error("NOT_FOUND");
      return { bytes: new Uint8Array(entry.bytes), version: entry.version, etag: entry.etag };
    },
  };
  const codec = {
    async decodeAndVerify(bytes: Uint8Array) {
      codecCalls++;
      return new TextDecoder().decode(bytes);
    },
  };
  const memory = new EncryptedRoomMemory<string>(
    blobs,
    { resolve: keyFn },
    codec,
    strictCanonical,
  );
  return { memory, blobMap, counts: () => ({ blobReads, codecCalls }) };
}

describe("EncryptedRoomMemory strict scope, CryptoKey, and locator guards", () => {
  it("maps non-plain or non-canonical retained scope to PRIVATE_ROOM_MEMORY_SCOPE_CHANGED instead of leaking canonicalJson errors", async () => {
    const realKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const { memory, counts } = makeFixture(async () => ({ key_ref: "key-v1", key: realKey }));
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("secret"));

    const before = counts();
    for (const badScope of [
      new Date() as unknown as MemoryScope,
      { ...SCOPE, extra: 1.5 } as unknown as MemoryScope,
    ]) {
      await expect(
        memory.read("actor-1", SCOPE, { ...record, scope: badScope }),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SCOPE_CHANGED");
    }
    expect(counts().blobReads).toBe(before.blobReads);
  });

  it("rejects spoofed plain-object keys and missing extractable flag with PRIVATE_ROOM_MEMORY_KEY_INVALID before blob read or encrypt", async () => {
    const realKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const blobMap = new Map<string, { bytes: Uint8Array; version: string; etag: string }>();
    const setup = makeFixture(async () => ({ key_ref: "key-v1", key: realKey }), blobMap);
    const record = await setup.memory.write("actor-1", SCOPE, new TextEncoder().encode("secret"));

    const spoofedKey = {
      type: "secret",
      algorithm: { name: "AES-GCM", length: 256 },
      extractable: false,
      usages: ["encrypt", "decrypt"],
    } as unknown as CryptoKey;

    const { memory, counts } = makeFixture(
      async () => ({ key_ref: "key-v1", key: spoofedKey }),
      blobMap,
    );
    await expect(memory.read("actor-1", SCOPE, record)).rejects.toThrow(
      "PRIVATE_ROOM_MEMORY_KEY_INVALID",
    );
    await expect(
      memory.write("actor-1", SCOPE, new TextEncoder().encode("secret")),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");
    expect(counts()).toEqual({ blobReads: 0, codecCalls: 0 });
  });

  it("rejects array-shaped object locators with PRIVATE_ROOM_MEMORY_OBJECT_CHANGED", async () => {
    const realKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const { memory } = makeFixture(async () => ({ key_ref: "key-v1", key: realKey }));
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("secret"));

    const arrayLocator = Object.assign([], {
      key: record.object.key,
      version: record.object.version,
      etag: record.object.etag,
    }) as unknown as EncryptedMemoryRecord["object"];

    await expect(
      memory.read("actor-1", SCOPE, { ...record, object: arrayLocator }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
  });

  it("rejects whitespace, blank-rendering, control-only, and format-only key_ref and object locator fields", async () => {
    const realKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const blanks = ["   ", "\u2800", "\u200b", "\u3164", "\u0085", "\u0000", "\u0007", "\uFFF9", "\u{13430}"];

    for (const blank of blanks) {
      const { memory: badKeyMem } = makeFixture(async () => ({ key_ref: blank, key: realKey }));
      await expect(
        badKeyMem.write("actor-1", SCOPE, new TextEncoder().encode("secret")),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");

      const badVersionBlobs: PrivateBlobStore = {
        async put(key) {
          return { key, version: blank, etag: "e1" };
        },
        async get() {
          throw new Error("NOT_FOUND");
        },
      };
      const badVersionMem = new EncryptedRoomMemory<string>(
        badVersionBlobs,
        { resolve: async () => ({ key_ref: "key-v1", key: realKey }) },
        { decodeAndVerify: async (bytes) => new TextDecoder().decode(bytes) },
        strictCanonical,
      );
      await expect(
        badVersionMem.write("actor-1", SCOPE, new TextEncoder().encode("secret")),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");

      const badEtagBlobs: PrivateBlobStore = {
        async put(key) {
          return { key, version: "v1", etag: blank };
        },
        async get() {
          throw new Error("NOT_FOUND");
        },
      };
      const badEtagMem = new EncryptedRoomMemory<string>(
        badEtagBlobs,
        { resolve: async () => ({ key_ref: "key-v1", key: realKey }) },
        { decodeAndVerify: async (bytes) => new TextDecoder().decode(bytes) },
        strictCanonical,
      );
      await expect(
        badEtagMem.write("actor-1", SCOPE, new TextEncoder().encode("secret")),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
    }

    const { memory } = makeFixture(async () => ({ key_ref: "key-v1", key: realKey }));
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("secret"));

    for (const blank of blanks) {
      await expect(
        memory.read("actor-1", SCOPE, { ...record, key_ref: blank }),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");
      await expect(
        memory.read("actor-1", SCOPE, { ...record, object: { ...record.object, version: blank } }),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
      await expect(
        memory.read("actor-1", SCOPE, { ...record, object: { ...record.object, etag: blank } }),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
    }
  });
});
