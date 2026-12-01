import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { coordinateKnowledgeFork } from "../src/backroom-privacy/knowledge-fork-coordinator.ts";

const scope = { ownerId: "recipient-owner", projectId: "recipient-project" };
const request = { releaseId: "release-001", manifestSha256: "a".repeat(64) };
const original = Buffer.from("synthetic accepted procedure");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture() {
  const state = { reservation: null, terminal: null, allocations: 0, staged: new Map(),
    authorized: true, missing: false, corrupt: false, loseReserve: false,
    loseStage: false, loseCommit: false, revokeBeforeCommit: false };
  const denied = { state: "refused", reason: "not_authorized" };
  const port = () => ({
    async reserveOrRead(actor, input) {
      if (!state.authorized || actor.ownerId !== scope.ownerId || actor.projectId !== scope.projectId) return denied;
      if (state.reservation && (input.releaseId !== state.reservation.releaseId || input.manifestSha256 !== state.reservation.manifestSha256))
        return { state: "refused", reason: "changed_request" };
      if (state.terminal) return state.terminal;
      if (!state.reservation) {
        state.allocations++;
        state.reservation = { ...input, recipient: { ...actor }, operationId: "operation-001", fence: "fence-001",
          objects: [{ selectionId: "accepted-001", sha256: sha(original), bytes: original.length }] };
      }
      if (state.loseReserve) { state.loseReserve = false; throw Error("lost reserve ack"); }
      return { state: "reserved", reservation: state.reservation };
    },
    async readSelected(r, item) {
      if (!state.authorized) return { state: "refused" };
      assert.deepEqual(r, state.reservation);
      assert.equal(item.selectionId, "accepted-001");
      if (state.missing) return { state: "pending" };
      return { state: "available", bytes: state.corrupt ? Buffer.alloc(original.length) : original };
    },
    async stageSelected(r, item, bytes) {
      if (!state.authorized) return "refused";
      assert.deepEqual(r, state.reservation);
      assert.equal(sha(bytes), item.sha256);
      state.staged.set(item.selectionId, Buffer.from(bytes));
      if (state.loseStage) { state.loseStage = false; throw Error("lost stage ack"); }
      return "staged";
    },
    async commitInactive(r) {
      if (state.revokeBeforeCommit) state.authorized = false;
      if (!state.authorized) return denied;
      assert.deepEqual(r, state.reservation);
      assert.equal(state.staged.size, r.objects.length);
      state.terminal = { state: "ready", operationId: r.operationId, childId: "fresh-child-001", active: false };
      if (state.loseCommit) { state.loseCommit = false; throw Error("lost commit ack"); }
      return state.terminal;
    },
    async refuseInvalid() {
      if (!state.authorized) return denied;
      if (!state.terminal) state.terminal = { state: "refused", reason: "invalid_selection" };
      return state.terminal;
    },
  });
  return { state, port };
}
test("duplicates recover the one original inactive child", async () => {
  const { state, port } = fixture();
  const result = await coordinateKnowledgeFork(port(), scope, request);
  assert.deepEqual(result, { state: "ready", operationId: "operation-001", childId: "fresh-child-001", active: false });
  assert.deepEqual(await coordinateKnowledgeFork(port(), scope, request), result);
  assert.equal(state.allocations, 1);
});
test("unknown reservation outcome retries exact original", async () => {
  const { state, port } = fixture();
  state.loseReserve = true;
  await assert.rejects(coordinateKnowledgeFork(port(), scope, request), /lost reserve ack/);
  assert.equal((await coordinateKnowledgeFork(port(), scope, request)).state, "ready");
  assert.equal(state.allocations, 1);
});
test("lost staging or commit acknowledgement never discloses staged child", async () => {
  for (const fault of ["loseStage", "loseCommit"]) {
    const { state, port } = fixture();
    state[fault] = true;
    assert.deepEqual(await coordinateKnowledgeFork(port(), scope, request), { state: "pending" });
    assert.equal((await coordinateKnowledgeFork(port(), scope, request)).state, "ready");
    assert.equal(state.allocations, 1);
    assert.deepEqual(state.staged.get("accepted-001"), original);
  }
});
test("missing original stays pending, recovers exact selected bytes", async () => {
  const { state, port } = fixture();
  state.missing = true;
  assert.deepEqual(await coordinateKnowledgeFork(port(), scope, request), { state: "pending", operationId: "operation-001" });
  assert.equal(state.staged.size, 0);
  state.missing = false;
  assert.equal((await coordinateKnowledgeFork(port(), scope, request)).state, "ready");
  assert.equal(state.allocations, 1);
});
test("corrupt selected bytes cannot stage or commit", async () => {
  const { state, port } = fixture();
  state.corrupt = true;
  assert.deepEqual(await coordinateKnowledgeFork(port(), scope, request), { state: "refused", reason: "invalid_selection" });
  assert.equal(state.staged.size, 0);
  state.corrupt = false;
  assert.equal((await coordinateKnowledgeFork(port(), scope, request)).state, "refused");
  assert.equal(state.allocations, 1);
});
test("changed request and cross-owner replay cannot expose existing child", async () => {
  const { state, port } = fixture();
  await coordinateKnowledgeFork(port(), scope, request);
  assert.deepEqual(await coordinateKnowledgeFork(port(), scope, { ...request, manifestSha256: "b".repeat(64) }), { state: "refused", reason: "changed_request" });
  assert.deepEqual(await coordinateKnowledgeFork(port(), { ...scope, ownerId: "other-owner" }, request), { state: "refused", reason: "not_authorized" });
  assert.equal(state.allocations, 1);
});
test("revocation between staging and commit refuses without exposing child", async () => {
  const { state, port } = fixture();
  state.revokeBeforeCommit = true;
  assert.deepEqual(await coordinateKnowledgeFork(port(), scope, request), { state: "refused", reason: "not_authorized" });
  assert.equal(state.terminal, null);
  assert.deepEqual(await coordinateKnowledgeFork(port(), scope, request), { state: "refused", reason: "not_authorized" });
});
test("malformed request is refused before reserve", async () => {
  const { state, port } = fixture();
  assert.equal((await coordinateKnowledgeFork(port(), scope, { ...request, releaseId: null })).state, "refused");
  assert.equal(state.allocations, 0);
});
test("a mismatched reservation is rejected without staging", async () => {
  const { state, port } = fixture();
  const p = port(), reserve = p.reserveOrRead;
  p.reserveOrRead = async (...args) => {
    const result = await reserve(...args);
    return { ...result, reservation: { ...result.reservation, recipient: { ...scope, ownerId: "wrong" } } };
  };
  assert.deepEqual(await coordinateKnowledgeFork(p, scope, request), { state: "refused", reason: "changed_request" });
  assert.equal(state.staged.size, 0);
});
