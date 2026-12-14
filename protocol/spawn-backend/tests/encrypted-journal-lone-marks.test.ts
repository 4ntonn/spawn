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

// Mn (U+0301, U+093C) and Me (U+20D0) marks with no base character name
// no key and no object version/etag.
const LONE_MARKS = ["\u0301", "\u20d0", "\u0301\u093c", " \u0301 ", "\u0301\u2800"];

async function makeKey() {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function makeMemory(
  keyFn: ScopedMemoryKeys["resolve"],
  putResult?: (
    key: string,
    ciphertext: Uint8Array,
  ) => EncryptedMemoryRecord["object"],
) {
  const blobMap = new Map<
    string,
    { bytes: Uint8Array; version: string; etag: string }
  >();
  const blobs: PrivateBlobStore = {
    async put(key, ciphertext) {
      if (putResult !== undefined) return putResult(key, ciphertext);
      const entry = { bytes: new Uint8Array(ciphertext), version: "v1", etag: "e1" };
      blobMap.set(key, entry);
      return { key, version: entry.version, etag: entry.etag };
    },
    async get(object) {
      const entry = blobMap.get(object.key);
      if (!entry) throw new Error("NOT_FOUND");
      return { bytes: new Uint8Array(entry.bytes), version: entry.version, etag: entry.etag };
    },
  };
  const keys: ScopedMemoryKeys = {
    async resolve(scope, actorId, action, retainedKeyRef) {
      return keyFn(scope, actorId, action, retainedKeyRef);
    },
  };
  const codec = {
    async decodeAndVerify(bytes: Uint8Array) {
      return new TextDecoder().decode(bytes);
    },
  };
  return new EncryptedRoomMemory<string>(blobs, keys, codec, canonical);
}

describe("EncryptedRoomMemory lone combining mark guards", () => {
  it("refuses a write whose resolved key_ref is only lone combining marks", async () => {
    const aesKey = await makeKey();
    for (const blank of LONE_MARKS) {
      const memory = makeMemory(async () => ({ key_ref: blank, key: aesKey }));
      await expect(
        memory.write("actor-1", SCOPE, new TextEncoder().encode("hello")),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");
    }
  });

  it("refuses a write whose stored object version or etag is only lone combining marks", async () => {
    const aesKey = await makeKey();
    for (const blank of LONE_MARKS) {
      const badVersion = makeMemory(
        async () => ({ key_ref: "key-v1", key: aesKey }),
        (key) => ({ key, version: blank, etag: "e1" }),
      );
      await expect(
        badVersion.write("actor-1", SCOPE, new TextEncoder().encode("hello")),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");

      const badEtag = makeMemory(
        async () => ({ key_ref: "key-v1", key: aesKey }),
        (key) => ({ key, version: "v1", etag: blank }),
      );
      await expect(
        badEtag.write("actor-1", SCOPE, new TextEncoder().encode("hello")),
      ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
    }
  });

  it("still reads a retained v1 record whose locators are only lone combining marks", async () => {
    // Records written before the fresh-write rule could carry a lone-mark
    // key_ref (bound into the AES-GCM AAD) or object version/etag; the
    // exact spelling must stay readable, separately for each locator.
    const aesKey = await makeKey();
    for (const field of ["key_ref", "version", "etag"] as const) {
      const blank = "\u0301";
      const keyRef = field === "key_ref" ? blank : "key-v1";
      const version = field === "version" ? blank : "v1";
      const etag = field === "etag" ? blank : "e1";
      const iv = new Uint8Array(12).fill(7);
      const aad = new TextEncoder().encode(
        canonical({
          version: "spawn.encrypted-backroom-memory.v1",
          scope: SCOPE,
          key_ref: keyRef,
        }),
      );
      const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: aad },
          aesKey,
          new TextEncoder().encode("hello"),
        ),
      );
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", ciphertext)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      const record: EncryptedMemoryRecord = {
        version: "spawn.encrypted-backroom-memory.v1",
        scope: SCOPE,
        key_ref: keyRef,
        algorithm: "AES-GCM-256",
        iv_base64: btoa(String.fromCharCode(...iv)),
        ciphertext_sha256: digest,
        ciphertext_bytes: ciphertext.byteLength,
        object: { key: `private-backrooms/${digest}`, version, etag },
      };
      const memory = new EncryptedRoomMemory<string>(
        {
          async put() {
            throw new Error("NOT_USED");
          },
          async get(object) {
            expect(object).toEqual(record.object);
            return { bytes: new Uint8Array(ciphertext), version, etag };
          },
        },
        {
          async resolve(_scope, _actorId, _action, retainedKeyRef) {
            expect(retainedKeyRef).toBe(keyRef);
            return { key_ref: keyRef, key: aesKey };
          },
        },
        {
          async decodeAndVerify(bytes: Uint8Array) {
            return new TextDecoder().decode(bytes);
          },
        },
        canonical,
      );
      await expect(memory.read("actor-1", SCOPE, record)).resolves.toBe("hello");
    }
    // A retained locator that was blank under the legacy rule stays refused.
    const memory = makeMemory(async () => ({ key_ref: "key-v1", key: aesKey }));
    const record = await memory.write(
      "actor-1",
      SCOPE,
      new TextEncoder().encode("hello"),
    );
    await expect(
      memory.read("actor-1", SCOPE, { ...record, key_ref: " " }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_KEY_INVALID");
    await expect(
      memory.read("actor-1", SCOPE, {
        ...record,
        object: { ...record.object, etag: " " },
      }),
    ).rejects.toThrow("PRIVATE_ROOM_MEMORY_OBJECT_CHANGED");
  });

  it("keeps a combining mark on a visible base, stored unchanged", async () => {
    const aesKey = await makeKey();
    const memory = makeMemory(async () => ({
      key_ref: "cafe\u0301-key",
      key: aesKey,
    }));
    const record = await memory.write(
      "actor-1",
      SCOPE,
      new TextEncoder().encode("hello"),
    );
    expect(record.key_ref).toBe("cafe\u0301-key");
    await expect(memory.read("actor-1", SCOPE, record)).resolves.toBe("hello");
  });
});
