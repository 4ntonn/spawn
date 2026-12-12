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
const CTRL = { project_ref: "proj-ctrl", room_ref: "room-ctrl" };

function makeEnvelope(id: string) {
  const payload = {
    kind: "request",
    purpose: "research",
    question_sha256: hash("q-" + id),
    input: null,
    capability: null,
    budget: { mode: "external_self", payer_ref: "actor-a", cap_micro_usd: null, authorization_ref: null },
    parent_thread: null,
  };
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "ag", question_id: "q-" + id, assignment_id: "t-" + id },
    source: A,
    target: B,
    actor: { principal_ref: "actor-a", installation_ref: null, agent_ref: null },
    message_id: id,
    thread_id: "t-" + id,
    reply_to: null,
    sequence: 1,
    original_key: id,
    grant: { ref: hash(["grant", A, B]), epoch: 1 },
    disclosure: { decision_ref: "dec", policy_sha256: hash("pol"), purpose: "research", recipient: B },
    expires_at_ms: 1_000_000,
    payload,
    payload_sha256: hash(payload),
  };
}

describe("offline-workbench corrupt stored research packet handling", () => {
  it("reports missing or non-canonical coordinator in research_inbox_v1 as OFFLINE_OBSERVATION_CHANGED and propagates through reconcileResearch", () => {
    for (const mutate of [
      (p: Record<string, unknown>) => {
        delete p.coordinator;
      },
      (p: Record<string, unknown>) => {
        p.coordinator = { "bad key": 1.5 };
      },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "offline-wb-corrupt-inbox-"));
      const control = new SqliteWorkbenchStore(join(dir, "ctrl.sqlite"), CTRL, () => 1000);
      const authority = {
        conversation: () => true,
        research: () => true,
        researchObservation: () => true,
      };
      const wa = new OfflineWorkspace(join(dir, "a.sqlite"), A, authority, { now: () => 1000 });
      const wb = new OfflineWorkspace(join(dir, "b.sqlite"), B, authority, { now: () => 1000 });
      try {
        const worker = new OfflineWorker(control, [
          { workspace: wa, serviceSubject: "svc-a" },
          { workspace: wb, serviceSubject: "svc-b" },
        ]);
        const d = wa.research.transport.append(makeEnvelope("m1"), "user") as {
          delivery_id: `sha256:${string}`;
          envelope_sha256: `sha256:${string}`;
        };
        const lease = wa.research.claim("svc-a")!;
        expect(lease).not.toBeNull();
        wb.research.transport.receive(lease.packet, "svc-a");

        const row = (
          wb.store.sql.exec("SELECT packet FROM research_inbox_v1 WHERE id=?", d.delivery_id) as {
            packet: string;
          }[]
        )[0];
        const parsed = JSON.parse(row.packet) as Record<string, unknown>;
        mutate(parsed);
        wb.store.sql.exec(
          "UPDATE research_inbox_v1 SET packet=? WHERE id=?",
          JSON.stringify(parsed),
          d.delivery_id,
        );

        const ref = { delivery_id: d.delivery_id, envelope_sha256: d.envelope_sha256, coordinator: A, target: B };
        expect(() => wb.research.observe(ref, "svc-a")).toThrow(/^OFFLINE_OBSERVATION_CHANGED$/);
        expect(() => worker.reconcileResearch(A, d.delivery_id, "user")).toThrow(
          /^OFFLINE_OBSERVATION_CHANGED$/,
        );
      } finally {
        wb.close();
        wa.close();
        control.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("refuses corrupt outbox packets in nextObservation, settle, and assertLease without leaking RESEARCH_INVALID", () => {
    for (const mutate of [
      (p: Record<string, unknown>) => {
        delete p.coordinator;
      },
      (p: Record<string, unknown>) => {
        p.coordinator = { "bad key": 1.5 };
      },
      (p: Record<string, unknown>) => {
        delete p.envelope_sha256;
      },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "offline-wb-corrupt-outbox-"));
      const store = new SqliteWorkbenchStore(join(dir, "q.sqlite"), A, () => 1000);
      try {
        let authCalls = 0;
        const q = new ResearchWorkbenchQueue(
          store,
          () => true,
          () => {
            authCalls++;
            return true;
          },
        );
        const d = q.transport.append(makeEnvelope("m1"), "user") as {
          delivery_id: string;
          envelope_sha256: string;
        };
        const lease = q.claim("svc")!;
        expect(lease).not.toBeNull();

        const row = (
          store.sql.exec("SELECT packet FROM research_outbox_v1 WHERE id=?", d.delivery_id) as {
            packet: string;
          }[]
        )[0];
        const parsed = JSON.parse(row.packet) as Record<string, unknown>;
        mutate(parsed);
        store.sql.exec(
          "UPDATE research_outbox_v1 SET packet=? WHERE id=?",
          JSON.stringify(parsed),
          d.delivery_id,
        );

        const ref = { delivery_id: d.delivery_id, envelope_sha256: d.envelope_sha256, coordinator: A, target: B };
        const obs = {
          delivery_id: d.delivery_id,
          envelope_sha256: d.envelope_sha256,
          status: "UNKNOWN",
          reason: "NO_FINAL_EVIDENCE",
        };
        expect(() => q.assertLease(lease, "svc")).toThrow(/^OFFLINE_LEASE_STALE$/);
        expect(() => q.nextObservation("svc")).toThrow(/^OFFLINE_OBSERVATION_CHANGED$/);
        expect(() => q.settle(ref, obs, "peer")).toThrow(/^OFFLINE_OBSERVATION_CHANGED$/);
        expect(authCalls).toBe(0);
        expect(store.sql.exec("SELECT id FROM offline_research_observations_v1")).toEqual([]);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("reconciles intact inbox and outbox packets cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "offline-wb-corrupt-ok-"));
    const control = new SqliteWorkbenchStore(join(dir, "ctrl.sqlite"), CTRL, () => 1000);
    const authority = {
      conversation: () => true,
      research: () => true,
      researchObservation: () => true,
    };
    const wa = new OfflineWorkspace(join(dir, "a.sqlite"), A, authority, { now: () => 1000 });
    const wb = new OfflineWorkspace(join(dir, "b.sqlite"), B, authority, { now: () => 1000 });
    try {
      const worker = new OfflineWorker(control, [
        { workspace: wa, serviceSubject: "svc-a" },
        { workspace: wb, serviceSubject: "svc-b" },
      ]);
      const d = wa.research.transport.append(makeEnvelope("m1"), "user") as {
        delivery_id: `sha256:${string}`;
        envelope_sha256: `sha256:${string}`;
      };
      const lease = wa.research.claim("svc-a")!;
      wa.research.assertLease(lease, "svc-a");
      wb.research.transport.receive(lease.packet, "svc-a");
      const reconciled = worker.reconcileResearch(A, d.delivery_id, "user");
      expect(reconciled.status).toBe("APPLIED");
    } finally {
      wb.close();
      wa.close();
      control.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
