import { describe, expect, it } from "vitest";
import {
  EncryptedRoomMemory,
  type EncryptedMemoryRecord,
  type MemoryScope,
  type PrivateBlobStore,
  type ScopedMemoryKeys,
} from "../src/backroom-privacy/encrypted-journal";
import { canonical } from "../src/common";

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

async function makeKey(usages: KeyUsage[]) {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, usages);
}

function makeMemory(
  keyFn: ScopedMemoryKeys["resolve"],
  blobMap = new Map<string, { bytes: Uint8Array; version: string; etag: string }>(),
  putResult?: (key: string, ciphertext: Uint8Array) => EncryptedMemoryRecord["object"],
) {
  let blobReads = 0;
  let keyCalls = 0;
  const blobs: PrivateBlobStore = {
    async put(key, ciphertext) {
      if (putResult !== undefined) return putResult(key, ciphertext);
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
  const keys: ScopedMemoryKeys = {
    async resolve(scope, actorId, action, retainedKeyRef) {
      keyCalls++;
      return keyFn(scope, actorId, action, retainedKeyRef);
    },
  };
  const codec = {
    async decodeAndVerify(bytes: Uint8Array) {
      return new TextDecoder().decode(bytes);
    },
  };
  const memory = new EncryptedRoomMemory<string>(blobs, keys, codec, canonical);
  return {
    memory,
    blobMap,
    counts: () => ({ blobReads, keyCalls }),
  };
}

describe("EncryptedRoomMemory retained record and key usage guards", () => {
  it("refuses read when retained record has missing or empty key_ref before resolving keys or reading blobs", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory, counts } = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }));
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("hello"));

    const beforeMissing = counts();
    await expect(
      memory.read("actor-1", SCOPE, {
        ...record,
        key_ref: undefined as unknown as string,
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");
    expect(counts()).toEqual(beforeMissing);

    await expect(
      memory.read("actor-1", SCOPE, { ...record, key_ref: "" }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");
    expect(counts()).toEqual(beforeMissing);
  });

  it("refuses read when retained object metadata has empty version/etag or is missing", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const blobMap = new Map<string, { bytes: Uint8Array; version: string; etag: string }>();
    const { memory } = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }), blobMap);
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("secret"));

    // Even if the blob store echoes empty version/etag, read must reject empty locator metadata.
    const stored = blobMap.get(record.object.key)!;
    blobMap.set(record.object.key, { ...stored, version: "", etag: "" });

    await expect(
      memory.read("actor-1", SCOPE, {
        ...record,
        object: { ...record.object, version: "", etag: "" },
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");

    await expect(
      memory.read("actor-1", SCOPE, {
        ...record,
        object: null as unknown as EncryptedMemoryRecord["object"],
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
  });

  it("rejects AES-GCM keys missing the required encrypt/decrypt usage with PRIVATE_ROOM_MEMORY_KEY_INVALID", async () => {
    const encryptOnly = await makeKey(["encrypt"]);
    const decryptOnly = await makeKey(["decrypt"]);

    const { memory: memWrite } = makeMemory(async () => ({
      key_ref: "key-v1",
      key: decryptOnly,
    }));
    await expect(
      memWrite.write("actor-1", SCOPE, new TextEncoder().encode("payload")),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");

    const fullKey = await makeKey(["encrypt", "decrypt"]);
    const blobMap = new Map<string, { bytes: Uint8Array; version: string; etag: string }>();
    const { memory: memSetup } = makeMemory(
      async () => ({ key_ref: "key-v1", key: fullKey }),
      blobMap,
    );
    const record = await memSetup.write("actor-1", SCOPE, new TextEncoder().encode("payload"));

    const { memory: memRead, counts } = makeMemory(
      async () => ({ key_ref: "key-v1", key: encryptOnly }),
      blobMap,
    );
    await expect(memRead.read("actor-1", SCOPE, record)).rejects.toThrow(
      "PRIVATE_ROOM_MEMORY_KEY_INVALID",
    );
    expect(counts().blobReads).toBe(0);
  });

  it("rejects non-Uint8Array plaintext in write with PRIVATE_ROOM_MEMORY_SIZE_INVALID", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory } = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }));
    await expect(
      memory.write("actor-1", SCOPE, null as unknown as Uint8Array),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SIZE_INVALID");
  });

  it("refuses read when expected scope or retained record.scope is missing/non-object before canonicalJson", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory, counts } = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }));
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("hello"));

    const before = counts();
    await expect(
      memory.read("actor-1", undefined as unknown as MemoryScope, {
        ...record,
        scope: undefined as unknown as MemoryScope,
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SCOPE_CHANGED");
    await expect(
      memory.read("actor-1", null as unknown as MemoryScope, {
        ...record,
        scope: null as unknown as MemoryScope,
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SCOPE_CHANGED");
    await expect(
      memory.read("actor-1", SCOPE, {
        ...record,
        scope: undefined as unknown as MemoryScope,
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SCOPE_CHANGED");
    expect(counts()).toEqual(before);
  });

  it("maps a non-cloneable write scope to PRIVATE_ROOM_MEMORY_SCOPE_CHANGED before resolving keys", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory, counts } = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }));
    const before = counts();
    await expect(
      memory.write("actor-1", { ...SCOPE, extra: () => {} } as unknown as MemoryScope, new TextEncoder().encode("hello")),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SCOPE_CHANGED");
    expect(counts()).toEqual(before);
  });

  it("maps a non-cloneable retained record to PRIVATE_ROOM_MEMORY_SCOPE_CHANGED before resolving keys or reading blobs", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory, counts } = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }));
    const record = await memory.write("actor-1", SCOPE, new TextEncoder().encode("hello"));
    const before = counts();
    await expect(
      memory.read("actor-1", SCOPE, { ...record, extra: () => {} } as unknown as EncryptedMemoryRecord),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_SCOPE_CHANGED");
    expect(counts()).toEqual(before);
  });

  it("maps a non-cloneable blob-store put result to PRIVATE_ROOM_MEMORY_OBJECT_CHANGED", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory } = makeMemory(
      async () => ({ key_ref: "key-v1", key: aesKey }),
      new Map(),
      (key) => ({ key, version: "v1", etag: "e1", extra: () => {} }) as unknown as EncryptedMemoryRecord["object"],
    );
    await expect(
      memory.write("actor-1", SCOPE, new TextEncoder().encode("hello")),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
  });

  it("lets a blob-store put failure surface instead of relabelling it PRIVATE_ROOM_MEMORY_OBJECT_CHANGED", async () => {
    const aesKey = await makeKey(["encrypt", "decrypt"]);
    const { memory } = makeMemory(
      async () => ({ key_ref: "key-v1", key: aesKey }),
      new Map(),
      () => {
        throw new Error("QUOTA_EXCEEDED");
      },
    );
    await expect(
      memory.write("actor-1", SCOPE, new TextEncoder().encode("hello")),
    ).rejects.toThrow("QUOTA_EXCEEDED");
  });
});
