import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  OfflineWorker,
  OfflineWorkspace,
  ResearchWorkbenchQueue,
  SqliteWorkbenchStore,
} from "../src/core/offline-workbench.mjs";
import * as wire from "../src/core/research-exchange.mjs";
import { hash } from "../src/core/offline-conversation.mjs";

const A = { project_ref: "proj-a", room_ref: "room-a" };
const B = { project_ref: "proj-b", room_ref: "room-b" };

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "offline-wb-guards-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEnvelope(source = A, target = B, id = "m1") {
  const payload = {
    kind: "request",
    purpose: "research",
    question_sha256: hash("q"),
    input: null,
    capability: null,
    budget: { mode: "external_self", payer_ref: "actor-a", cap_micro_usd: null, authorization_ref: null },
    parent_thread: null,
  };
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "ag", question_id: "q", assignment_id: "t1" },
    source,
    target,
    actor: { principal_ref: "actor-a", installation_ref: null, agent_ref: null },
    message_id: id,
    thread_id: "t1",
    reply_to: null,
    sequence: 1,
    original_key: id,
    grant: { ref: hash(["grant", source, target]), epoch: 1 },
    disclosure: { decision_ref: "dec", policy_sha256: hash("pol"), purpose: "research", recipient: target },
    expires_at_ms: 1_000_000,
    payload,
    payload_sha256: hash(payload),
  };
}

describe("offline-workbench guards", () => {
  it("SqliteWorkbenchStore rejects non-function clock upfront and callable thenables in atomic()", () => {
    withTempDir((dir) => {
      expect(
        () => new SqliteWorkbenchStore(join(dir, "bad-clock.sqlite"), A, "not-a-fn" as never),
      ).toThrow("OFFLINE_CLOCK");

      const store = new SqliteWorkbenchStore(join(dir, "ok.sqlite"), A, () => 1000);
      try {
        const callableThenable = Object.assign(() => {}, { then: () => {} });
        expect(() => store.atomic(() => callableThenable)).toThrow("OFFLINE_ASYNC_TRANSACTION");
      } finally {
        store.close();
      }
    });
  });

  it("ResearchWorkbenchQueue maps malformed leases, malformed refs/observations, and corrupt stored JSON to domain errors", () => {
    withTempDir((dir) => {
      const store = new SqliteWorkbenchStore(join(dir, "q.sqlite"), A, () => 1000);
      try {
        const q = new ResearchWorkbenchQueue(store, () => true, () => true);
        expect(() => q.assertLease(null as never, "svc")).toThrow("OFFLINE_LEASE_STALE");
        expect(() => q.assertLease({} as never, "svc")).toThrow("OFFLINE_LEASE_STALE");
        expect(() => q.observe(undefined as never, "svc")).toThrow("OFFLINE_OBSERVATION_CHANGED");
        expect(() => q.observe(null as never, "svc")).toThrow("OFFLINE_OBSERVATION_CHANGED");

        const receipt = q.transport.append(makeEnvelope(), "user");
        const lease = q.claim("svc");
        expect(lease).not.toBeNull();
        const ref = {
          delivery_id: receipt.delivery_id,
          envelope_sha256: receipt.envelope_sha256,
          coordinator: A,
          target: B,
        };
        expect(() => q.settle(ref, null as never, "peer")).toThrow("OFFLINE_OBSERVATION_CHANGED");

        // Corrupt stored observation JSON
        q.nextObservation("svc");
        store.sql.exec("UPDATE offline_research_observations_v1 SET body=? WHERE id=?", "{corrupt", receipt.delivery_id);
        expect(() => q.observation(receipt.delivery_id, "user")).toThrow("OFFLINE_OBSERVATION_CHANGED");

        // Missing research_thread_v1 row must throw OFFLINE_LEASE_STALE instead of TypeError
        store.sql.exec("DELETE FROM research_thread_v1");
        expect(() => q.assertLease(lease as never, "svc")).toThrow("OFFLINE_LEASE_STALE");

        // Corrupt research_outbox_v1 packet JSON
        store.sql.exec("UPDATE research_outbox_v1 SET packet=? WHERE id=?", "{corrupt", receipt.delivery_id);
        expect(() => q.assertLease(lease as never, "svc")).toThrow("OFFLINE_LEASE_STALE");
      } finally {
        store.close();
      }
    });
  });

  it("OfflineWorkspace and OfflineWorker reject malformed constructor inputs and blank worker-cursor", () => {
    withTempDir((dir) => {
      expect(
        () => new OfflineWorkspace(join(dir, "ws-bad.sqlite"), A, null as never),
      ).toThrow("OFFLINE_AUTHORITY_REQUIRED");

      const auth = { conversation: () => true, research: () => true, researchObservation: () => true };
      const control = new SqliteWorkbenchStore(join(dir, "ctrl.sqlite"), { project_ref: "ctrl", room_ref: "w" }, () => 1000);
      const ws = new OfflineWorkspace(join(dir, "ws.sqlite"), A, auth, { now: () => 1000 });
      try {
        expect(() => new OfflineWorker(control, [null as never])).toThrow("OFFLINE_WORKER_SCOPE");
        expect(() => new OfflineWorker(control, [{ workspace: ws, serviceSubject: "svc" }], null as never)).toThrow("OFFLINE_WORKER_LIMIT");

        const worker = new OfflineWorker(control, [{ workspace: ws, serviceSubject: "svc" }]);
        control.atomic(() => control.setMeta("worker-cursor", ""));
        expect(() => worker.tick(1)).toThrow("OFFLINE_CURSOR");
        control.atomic(() => control.setMeta("worker-cursor", "  "));
        expect(() => worker.tick(1)).toThrow("OFFLINE_CURSOR");
      } finally {
        ws.close();
        control.close();
      }
    });
  });

  it("rejects zero, throwing, and non-callable clocks with OFFLINE_CLOCK in SqliteWorkbenchStore.now()", () => {
    withTempDir((dir) => {
      const zero = new SqliteWorkbenchStore(join(dir, "zero.sqlite"), A, () => 0);
      const throwing = new SqliteWorkbenchStore(join(dir, "throw.sqlite"), A, () => {
        throw new Error("clock offline");
      });
      const mutated = new SqliteWorkbenchStore(join(dir, "mut.sqlite"), A, () => 1000);
      (mutated as unknown as { clock: unknown }).clock = "not-a-function";
      try {
        expect(() => zero.now()).toThrow("OFFLINE_CLOCK");
        expect(() => throwing.now()).toThrow("OFFLINE_CLOCK");
        expect(() => mutated.now()).toThrow("OFFLINE_CLOCK");
      } finally {
        zero.close();
        throwing.close();
        mutated.close();
      }
    });
  });
});
