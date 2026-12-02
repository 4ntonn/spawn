import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  coordinateKnowledgeFork,
  type ForkReply,
  type ForkRequest,
  type ForkScope,
  type KnowledgeForkPort,
} from "../src/backroom-privacy/knowledge-fork-coordinator";

const SCOPE: ForkScope = { ownerId: "owner_1", projectId: "project_1" };
const REQUEST: ForkRequest = { releaseId: "rel_1", manifestSha256: "a".repeat(64) };
const BYTES = new Uint8Array([1, 2, 3, 4]);
const OBJECT = { selectionId: "sel_1", sha256: createHash("sha256").update(BYTES).digest("hex"), bytes: BYTES.length };
const RESERVATION = {
  operationId: "op_1",
  recipient: SCOPE,
  releaseId: REQUEST.releaseId,
  manifestSha256: REQUEST.manifestSha256,
  fence: "fence_1",
  objects: [OBJECT],
};

function port(reserve: unknown, commit: unknown): KnowledgeForkPort {
  return {
    async reserveOrRead() {
      return structuredClone(reserve) as never;
    },
    async readSelected() {
      return { state: "available", bytes: new Uint8Array(BYTES) };
    },
    async stageSelected() {
      return "staged";
    },
    async commitInactive() {
      return structuredClone(commit) as never;
    },
    async refuseInvalid() {
      return { state: "refused", reason: "invalid_selection" };
    },
  };
}
const reserved = { state: "reserved", reservation: RESERVATION };

test("the three public refusal reasons are relayed unchanged", async () => {
  for (const reason of ["not_authorized", "changed_request", "invalid_selection"] as const) {
    const reply: ForkReply = { state: "refused", reason };
    await expect(coordinateKnowledgeFork(port(reply, null), SCOPE, REQUEST)).resolves.toEqual(reply);
    await expect(coordinateKnowledgeFork(port(reserved, reply), SCOPE, REQUEST)).resolves.toEqual(reply);
  }
});

test("a reservation refusal with an unknown or missing reason is not relayed to the caller", async () => {
  for (const refusal of [
    { state: "refused", reason: "revoked:owner_9:grant_77" },
    { state: "refused" },
    { state: "refused", reason: { grant: "grant_77" } },
  ]) {
    await expect(coordinateKnowledgeFork(port(refusal, null), SCOPE, REQUEST)).rejects.toThrow("FORK_REFUSAL_INVALID");
  }
});

test("a commit refusal with an unknown reason stays pending like any unknown outcome", async () => {
  for (const refusal of [{ state: "refused", reason: "child_42_revoked" }, { state: "refused" }]) {
    await expect(coordinateKnowledgeFork(port(reserved, refusal), SCOPE, REQUEST)).resolves.toEqual({ state: "pending" });
  }
});
