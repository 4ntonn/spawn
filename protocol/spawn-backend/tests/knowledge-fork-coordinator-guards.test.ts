import { createHash } from "node:crypto";
import vm from "node:vm";
import { expect, test } from "vitest";
import {
  coordinateKnowledgeFork,
  verifiedKnowledgeForkPort,
  type ForkObject,
  type ForkRequest,
  type ForkReservation,
  type ForkScope,
  type KnowledgeForkPort,
  type QualifiedReleaseCodec,
  type VerifiedForkHost,
} from "../src/backroom-privacy/knowledge-fork-coordinator";

const SCOPE: ForkScope = { ownerId: "owner_1", projectId: "project_1" };
const CANONICAL = '{"release":"v1"}';
const MANIFEST_SHA = createHash("sha256").update(CANONICAL, "utf8").digest("hex");
const REQUEST: ForkRequest = { releaseId: "rel_1", manifestSha256: MANIFEST_SHA };
const OBJ_BYTES = new Uint8Array([1, 2, 3, 4]);
const OBJ_SHA = createHash("sha256").update(OBJ_BYTES).digest("hex");

test("coordinateKnowledgeFork calls refuseInvalid instead of stranding pending on sparse or null reservation objects", async () => {
  let refusedInvalid = 0;
  const sparseObjects = new Array<ForkObject>(2);
  sparseObjects[0] = { selectionId: "sel_1", sha256: OBJ_SHA, bytes: OBJ_BYTES.length };

  const port: KnowledgeForkPort = {
    async reserveOrRead() {
      return {
        state: "reserved",
        reservation: {
          operationId: "op_1",
          recipient: SCOPE,
          releaseId: REQUEST.releaseId,
          manifestSha256: REQUEST.manifestSha256,
          fence: "fence_1",
          objects: sparseObjects,
        },
      };
    },
    async readSelected() {
      throw new Error("should not read invalid reservation");
    },
    async stageSelected() {
      throw new Error("should not stage invalid reservation");
    },
    async commitInactive() {
      throw new Error("should not commit invalid reservation");
    },
    async refuseInvalid() {
      refusedInvalid++;
      return { state: "refused", reason: "invalid_selection" };
    },
  };

  await expect(coordinateKnowledgeFork(port, SCOPE, REQUEST)).resolves.toEqual({
    state: "refused",
    reason: "invalid_selection",
  });
  expect(refusedInvalid).toBe(1);
});

test("verifiedKnowledgeForkPort refuses absent or malformed release data before authorizing", async () => {
  let authorizeCalls = 0;
  let readObjectCalls = 0;

  const sparseSelection = new Array<{ selectionId: string }>(2);
  sparseSelection[0] = { selectionId: "sel_1" };

  const release = {
    schemaVersion: "backrooms.knowledge.release-selection.v1",
    authority: "context_only",
    releaseId: REQUEST.releaseId,
    recipient: SCOPE,
    childState: "inactive",
    issuedAt: "100",
    expiresAt: "1000",
    selection: [{ selectionId: "sel_1" }],
  };
  const codec: Pick<QualifiedReleaseCodec, "verifyReleasedObjectBytes"> = {
    async verifyReleasedObjectBytes() {
      throw new Error("should not verify");
    },
  };

  const host: VerifiedForkHost = {
    async readOriginal() {
      return { state: "absent" };
    },
    async readManifest() {
      return { state: "available", canonical: CANONICAL };
    },
    async authorize() {
      authorizeCalls++;
      return { state: "current", fence: "fence_1" };
    },
    async readObject() {
      readObjectCalls++;
      return { state: "available", bytes: OBJ_BYTES, openings: null };
    },
    async reserveVerified() {
      throw new Error("should not reserve");
    },
    now: () => "500",
    async readSelected() {
      return { state: "refused" };
    },
    async stageSelected() {
      return "refused";
    },
    async commitInactive() {
      return { state: "refused", reason: "invalid_selection" };
    },
    async refuseInvalid() {
      return { state: "refused", reason: "invalid_selection" };
    },
  };

  for (const decoded of [null, { ...release, recipient: null }, { ...release, selection: sparseSelection }]) {
    const port = verifiedKnowledgeForkPort({
      ...codec,
      decodeCanonicalKnowledgeReleaseSelection: () => decoded as never,
    }, host);
    await expect(port.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
      state: "refused",
      reason: "invalid_selection",
    });
  }
  expect(authorizeCalls).toBe(0);
  expect(readObjectCalls).toBe(0);
});

test("verifiedKnowledgeForkPort keeps incomplete or mismatched reservation replies pending", async () => {
  const codec: QualifiedReleaseCodec = {
    decodeCanonicalKnowledgeReleaseSelection() {
      return {
        schemaVersion: "backrooms.knowledge.release-selection.v1",
        authority: "context_only",
        releaseId: REQUEST.releaseId,
        recipient: SCOPE,
        childState: "inactive",
        issuedAt: "100",
        expiresAt: "1000",
        selection: [{ selectionId: "sel_1" }],
      };
    },
    async verifyReleasedObjectBytes() {
      return {
        selectionId: "sel_1",
        sha256: OBJ_SHA,
        sizeBytes: OBJ_BYTES.length,
        bytes: OBJ_BYTES,
      };
    },
  };

  // Sparse array with same length (1) bypasses Array.prototype.every in sameObjects
  const tamperedObjects = new Array<ForkObject>(1);
  const reservation: ForkReservation = {
    operationId: "op_1",
    recipient: SCOPE,
    releaseId: REQUEST.releaseId,
    manifestSha256: REQUEST.manifestSha256,
    fence: "fence_1",
    objects: tamperedObjects,
  };
  const host: VerifiedForkHost = {
    async readOriginal() {
      return { state: "absent" };
    },
    async readManifest() {
      return { state: "available", canonical: CANONICAL };
    },
    async authorize() {
      return { state: "current", fence: "fence_1" };
    },
    async readObject() {
      return { state: "available", bytes: OBJ_BYTES, openings: null };
    },
    async reserveVerified(_scope, _req, _canonical, fence): Promise<{
      state: "reserved";
      reservation: ForkReservation;
    }> {
      return { state: "reserved", reservation: { ...reservation, fence } };
    },
    now: () => "500",
    async readSelected() {
      return { state: "refused" };
    },
    async stageSelected() {
      return "refused";
    },
    async commitInactive() {
      return { state: "refused", reason: "invalid_selection" };
    },
    async refuseInvalid() {
      return { state: "refused", reason: "invalid_selection" };
    },
  };

  const port = verifiedKnowledgeForkPort(codec, host);
  await expect(port.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
    state: "pending",
  });
  for (const reply of [null, { state: "reserved", reservation: null }, {
    state: "reserved", reservation: { ...reservation, recipient: null },
  }]) {
    let effects = 0;
    const pendingPort = verifiedKnowledgeForkPort(codec, {
      ...host,
      reserveVerified: async () => reply as never,
      readSelected: async () => { effects++; return { state: "refused" }; },
      stageSelected: async () => { effects++; return "refused"; },
      commitInactive: async () => { effects++; return { state: "refused", reason: "invalid_selection" }; },
      refuseInvalid: async () => { effects++; return { state: "refused", reason: "invalid_selection" }; },
    });
    await expect(coordinateKnowledgeFork(pendingPort, SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });
    expect(effects).toBe(0);
  }
  const lostOriginal = verifiedKnowledgeForkPort(codec, {
    ...host,
    readOriginal: async () => null as never,
    readManifest: async () => { throw new Error("unknown original cannot admit a new reservation"); },
  });
  await expect(lostOriginal.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });
});

test("coordinateKnowledgeFork keeps unknown readSelected outcomes pending instead of calling refuseInvalid", async () => {
  let refusedInvalid = 0;
  const port: KnowledgeForkPort = {
    async reserveOrRead() {
      return {
        state: "reserved",
        reservation: {
          operationId: "op_1",
          recipient: SCOPE,
          releaseId: REQUEST.releaseId,
          manifestSha256: REQUEST.manifestSha256,
          fence: "fence_1",
          objects: [{ selectionId: "sel_1", sha256: OBJ_SHA, bytes: OBJ_BYTES.length }],
        },
      };
    },
    async readSelected() {
      return { state: "unknown" } as never;
    },
    async stageSelected() {
      throw new Error("should not stage");
    },
    async commitInactive() {
      throw new Error("should not commit");
    },
    async refuseInvalid() {
      refusedInvalid++;
      return { state: "refused", reason: "invalid_selection" };
    },
  };

  await expect(coordinateKnowledgeFork(port, SCOPE, REQUEST)).resolves.toEqual({
    state: "pending",
    operationId: "op_1",
  });
  expect(refusedInvalid).toBe(0);
});

test("coordinateKnowledgeFork keeps a null, undefined or reservation-less reserveOrRead outcome pending instead of throwing TypeError", async () => {
  const reservation = {
    operationId: "op_1", recipient: SCOPE, releaseId: REQUEST.releaseId,
    manifestSha256: REQUEST.manifestSha256, fence: "fence_1",
    objects: [{ selectionId: "sel_1", sha256: OBJ_SHA, bytes: OBJ_BYTES.length }],
  };
  for (const outcome of [
    null, undefined, { state: "weird" }, { state: "weird", reservation },
    { state: "reserved", reservation: null },
    { state: "reserved", reservation: { ...reservation, recipient: null } },
  ]) {
    let calls = 0;
    const port: KnowledgeForkPort = {
      async reserveOrRead() {
        return outcome as never;
      },
      async readSelected() {
        calls++;
        throw new Error("should not read");
      },
      async stageSelected() {
        calls++;
        throw new Error("should not stage");
      },
      async commitInactive() {
        calls++;
        throw new Error("should not commit");
      },
      async refuseInvalid() {
        calls++;
        return { state: "refused", reason: "invalid_selection" };
      },
    };
    await expect(coordinateKnowledgeFork(port, SCOPE, REQUEST)).resolves.toEqual({
      state: "pending",
    });
    expect(calls).toBe(0);
  }
});

type Es2024ArrayBuffer = ArrayBuffer & {
  resize(newByteLength: number): void;
  transfer(): ArrayBuffer;
};

test("coordinateKnowledgeFork and verifiedKnowledgeForkPort harden Uint8Array snapshots across detached, OOB resized, revoked Proxy, forged subclass, and cross-realm inputs", async () => {
  const ab = new ArrayBuffer(OBJ_BYTES.length) as Es2024ArrayBuffer;
  const detached = new Uint8Array(ab);
  ab.transfer();

  const rab = new (ArrayBuffer as unknown as new (len: number, opts: { maxByteLength: number }) => Es2024ArrayBuffer)(
    OBJ_BYTES.length,
    { maxByteLength: OBJ_BYTES.length + 16 },
  );
  const oob = new Uint8Array(rab, 0, OBJ_BYTES.length);
  rab.resize(1);

  const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array(OBJ_BYTES), {});
  revoke();

  class ForgedLength extends Uint8Array {
    override get byteLength() {
      return OBJ_BYTES.length;
    }
  }
  const forged = new ForgedLength(OBJ_BYTES.length + 8);
  const crossRealm = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...OBJ_BYTES])})`) as Uint8Array;

  const baseReservation: ForkReservation = {
    operationId: "op_1",
    recipient: SCOPE,
    releaseId: REQUEST.releaseId,
    manifestSha256: REQUEST.manifestSha256,
    fence: "fence_1",
    objects: [{ selectionId: "sel_1", sha256: OBJ_SHA, bytes: OBJ_BYTES.length }],
  };

  for (const bad of [detached, oob, revoked, forged]) {
    let refusedInvalid = 0;
    const port: KnowledgeForkPort = {
      async reserveOrRead() {
        return { state: "reserved", reservation: baseReservation };
      },
      async readSelected() {
        return { state: "available", bytes: bad };
      },
      async stageSelected() {
        throw new Error("should not stage invalid bytes");
      },
      async commitInactive() {
        throw new Error("should not commit invalid bytes");
      },
      async refuseInvalid() {
        refusedInvalid++;
        return { state: "refused", reason: "invalid_selection" };
      },
    };
    await expect(coordinateKnowledgeFork(port, SCOPE, REQUEST)).resolves.toEqual({
      state: "refused",
      reason: "invalid_selection",
    });
    expect(refusedInvalid).toBe(1);
  }

  let staged: Uint8Array | null = null;
  const crossPort: KnowledgeForkPort = {
    async reserveOrRead() {
      return { state: "reserved", reservation: baseReservation };
    },
    async readSelected() {
      return { state: "available", bytes: crossRealm };
    },
    async stageSelected(_r, _s, bytes) {
      staged = bytes;
      return "staged";
    },
    async commitInactive() {
      return { state: "ready", operationId: "op_1", childId: "child_1", active: false };
    },
    async refuseInvalid() {
      throw new Error("should accept cross-realm Uint8Array");
    },
  };
  await expect(coordinateKnowledgeFork(crossPort, SCOPE, REQUEST)).resolves.toEqual({
    state: "ready",
    operationId: "op_1",
    childId: "child_1",
    active: false,
  });
  expect(staged).toEqual(OBJ_BYTES);

  const makeCodec = (verifiedBytes: Uint8Array): QualifiedReleaseCodec => ({
    decodeCanonicalKnowledgeReleaseSelection() {
      return {
        schemaVersion: "backrooms.knowledge.release-selection.v1",
        authority: "context_only",
        releaseId: REQUEST.releaseId,
        recipient: SCOPE,
        childState: "inactive",
        issuedAt: "100",
        expiresAt: "1000",
        selection: [{ selectionId: "sel_1" }],
      };
    },
    async verifyReleasedObjectBytes() {
      return {
        selectionId: "sel_1",
        sha256: OBJ_SHA,
        sizeBytes: OBJ_BYTES.length,
        bytes: verifiedBytes,
      };
    },
  });

  const makeHost = (readBytes: Uint8Array): VerifiedForkHost => ({
    async readOriginal() {
      return { state: "absent" };
    },
    async readManifest() {
      return { state: "available", canonical: CANONICAL };
    },
    async authorize() {
      return { state: "current", fence: "fence_1" };
    },
    async readObject() {
      return { state: "available", bytes: readBytes, openings: null };
    },
    async reserveVerified(_scope, _req, _canonical, fence) {
      return { state: "reserved", reservation: { ...baseReservation, fence } };
    },
    now: () => "500",
    async readSelected() {
      return { state: "refused" };
    },
    async stageSelected() {
      return "refused";
    },
    async commitInactive() {
      return { state: "refused", reason: "invalid_selection" };
    },
    async refuseInvalid() {
      return { state: "refused", reason: "invalid_selection" };
    },
  });

  for (const bad of [detached, oob, revoked]) {
    const portBadRead = verifiedKnowledgeForkPort(makeCodec(OBJ_BYTES), makeHost(bad));
    await expect(portBadRead.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
      state: "refused",
      reason: "invalid_selection",
    });

    const portBadVerified = verifiedKnowledgeForkPort(makeCodec(bad), makeHost(OBJ_BYTES));
    await expect(portBadVerified.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
      state: "refused",
      reason: "invalid_selection",
    });
  }

  const portCross = verifiedKnowledgeForkPort(makeCodec(crossRealm), makeHost(crossRealm));
  await expect(portCross.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
    state: "reserved",
    reservation: baseReservation,
  });
});
