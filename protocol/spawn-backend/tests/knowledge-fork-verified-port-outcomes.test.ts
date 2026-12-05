import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  verifiedKnowledgeForkPort,
  type ForkRequest,
  type ForkScope,
  type QualifiedReleaseCodec,
  type VerifiedForkHost,
} from "../src/backroom-privacy/knowledge-fork-coordinator";

const SCOPE: ForkScope = { ownerId: "owner_1", projectId: "project_1" };
const CANONICAL = '{"release":"v1"}';
const MANIFEST_SHA = createHash("sha256").update(CANONICAL, "utf8").digest("hex");
const REQUEST: ForkRequest = { releaseId: "rel_1", manifestSha256: MANIFEST_SHA };
const OBJ_BYTES = new Uint8Array([1, 2, 3, 4]);
const OBJ_SHA = createHash("sha256").update(OBJ_BYTES).digest("hex");

function makeCodec(): QualifiedReleaseCodec {
  return {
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
}

function makeHost(overrides: Partial<VerifiedForkHost>): VerifiedForkHost {
  return {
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
      return { state: "available", openings: {}, bytes: OBJ_BYTES };
    },
    async reserveVerified(recipient, original, _canonical, fence, objects) {
      return {
        state: "reserved",
        reservation: {
          operationId: "op_1",
          recipient,
          releaseId: original.releaseId,
          manifestSha256: original.manifestSha256,
          fence,
          objects,
        },
      };
    },
    async readSelected() {
      throw new Error("unused");
    },
    async stageSelected() {
      throw new Error("unused");
    },
    async commitInactive() {
      throw new Error("unused");
    },
    async refuseInvalid() {
      throw new Error("unused");
    },
    now: () => "500",
    ...overrides,
  };
}

test("verifiedKnowledgeForkPort treats null/malformed and unknown host replies as pending instead of throwing or refusing", async () => {
  const codec = makeCodec();
  const nonTerminalReplies: unknown[] = [null, undefined, "oops", [], {}, { state: "unknown" }];

  for (const reply of nonTerminalReplies) {
    const portManifest = verifiedKnowledgeForkPort(
      codec,
      makeHost({ readManifest: async () => reply as never }),
    );
    await expect(portManifest.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });

    const portFirstAuth = verifiedKnowledgeForkPort(
      codec,
      makeHost({ authorize: async () => reply as never }),
    );
    await expect(portFirstAuth.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });

    const portObject = verifiedKnowledgeForkPort(
      codec,
      makeHost({ readObject: async () => reply as never }),
    );
    await expect(portObject.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });

    let authCalls = 0;
    const portSecondAuth = verifiedKnowledgeForkPort(
      codec,
      makeHost({
        authorize: async () => {
          authCalls += 1;
          return authCalls === 1 ? { state: "current", fence: "fence_1" } : (reply as never);
        },
      }),
    );
    await expect(portSecondAuth.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });
  }
});

test("verifiedKnowledgeForkPort still maps explicit refused host replies to not_authorized", async () => {
  const codec = makeCodec();

  const portManifest = verifiedKnowledgeForkPort(
    codec,
    makeHost({ readManifest: async () => ({ state: "refused" }) }),
  );
  await expect(portManifest.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
    state: "refused",
    reason: "not_authorized",
  });

  const portFirstAuth = verifiedKnowledgeForkPort(
    codec,
    makeHost({ authorize: async () => ({ state: "refused" }) }),
  );
  await expect(portFirstAuth.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
    state: "refused",
    reason: "not_authorized",
  });

  const portObject = verifiedKnowledgeForkPort(
    codec,
    makeHost({ readObject: async () => ({ state: "refused" }) }),
  );
  await expect(portObject.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
    state: "refused",
    reason: "not_authorized",
  });

  let authCalls = 0;
  const portSecondAuth = verifiedKnowledgeForkPort(
    codec,
    makeHost({
      authorize: async () => {
        authCalls += 1;
        return authCalls === 1 ? { state: "current", fence: "fence_1" } : { state: "refused" };
      },
    }),
  );
  await expect(portSecondAuth.reserveOrRead(SCOPE, REQUEST)).resolves.toEqual({
    state: "refused",
    reason: "not_authorized",
  });
});
