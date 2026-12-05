import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ResearchWorkbenchQueue,
  SqliteWorkbenchStore,
} from "../src/core/offline-workbench.mjs";
import * as wire from "../src/core/research-exchange.mjs";
import { hash } from "../src/core/offline-conversation.mjs";

const A = { project_ref: "proj-a", room_ref: "room-a" };
const B = { project_ref: "proj-b", room_ref: "room-b" };

function envelope(id: string) {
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

type Receipt = { delivery_id: string; envelope_sha256: string };

/** Two issued deliveries whose stored packets were swapped between their rows,
 * the same corruption the transport's id-keyed methods refuse (#512, #517, #531). */
function swapped(run: (q: ResearchWorkbenchQueue<string>, d1: Receipt, d2: Receipt, store: SqliteWorkbenchStore) => void) {
  const dir = mkdtempSync(join(tmpdir(), "offline-wb-binding-"));
  const store = new SqliteWorkbenchStore(join(dir, "q.sqlite"), A, () => 1000);
  try {
    const q = new ResearchWorkbenchQueue(store, () => true, () => true);
    const d1 = q.transport.append(envelope("m1"), "user") as Receipt;
    const d2 = q.transport.append(envelope("m2"), "user") as Receipt;
    expect(q.claim("svc")).not.toBeNull();
    expect(q.claim("svc")).not.toBeNull();
    const packet = (id: string) =>
      (store.sql.exec("SELECT packet FROM research_outbox_v1 WHERE id=?", id) as { packet: string }[])[0].packet;
    const p1 = packet(d1.delivery_id),
      p2 = packet(d2.delivery_id);
    store.sql.exec("UPDATE research_outbox_v1 SET packet=? WHERE id=?", p2, d1.delivery_id);
    store.sql.exec("UPDATE research_outbox_v1 SET packet=? WHERE id=?", p1, d2.delivery_id);
    run(q, d1, d2, store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const observations = (store: SqliteWorkbenchStore) =>
  store.sql.exec("SELECT id FROM offline_research_observations_v1") as { id: string }[];

describe("ResearchWorkbenchQueue binds a stored outbox packet to its delivery id", () => {
  it("nextObservation refuses a row whose packet names another delivery", () => {
    swapped((q, _d1, _d2, store) => {
      expect(() => q.nextObservation("svc")).toThrow("OFFLINE_OBSERVATION_CHANGED");
      expect(observations(store)).toEqual([]);
    });
  });

  it("settle refuses a reference whose row holds another delivery's packet", () => {
    swapped((q, d1, d2, store) => {
      // The caller names d1 together with the envelope stored in d1's row (d2's).
      const ref = { delivery_id: d1.delivery_id, envelope_sha256: d2.envelope_sha256, coordinator: A, target: B };
      const unknown = { ...ref, status: "UNKNOWN", reason: "NO_FINAL_EVIDENCE" };
      delete (unknown as Partial<typeof ref>).coordinator;
      delete (unknown as Partial<typeof ref>).target;
      expect(() => q.settle(ref, unknown, "peer")).toThrow("OFFLINE_OBSERVATION_CHANGED");
      expect(observations(store)).toEqual([]);
      store.sql.exec("UPDATE research_outbox_v1 SET state='delivered' WHERE id=?", d1.delivery_id);
      expect(() => q.settle(ref, unknown, "peer")).toThrow("OFFLINE_OBSERVATION_CHANGED");
    });
  });

  it("recordRecoveryFailure refuses a reference whose row holds another delivery's packet", () => {
    swapped((q, d1, d2, store) => {
      const ref = { delivery_id: d1.delivery_id, envelope_sha256: d2.envelope_sha256, coordinator: A, target: B };
      expect(() => q.recordRecoveryFailure(ref, "svc")).toThrow("OFFLINE_OBSERVATION_CHANGED");
      expect(observations(store)).toEqual([]);
    });
  });

  it("still observes, settles and records failures for intact rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "offline-wb-binding-"));
    const store = new SqliteWorkbenchStore(join(dir, "q.sqlite"), A, () => 1000);
    try {
      const q = new ResearchWorkbenchQueue(store, () => true, () => true);
      const d1 = q.transport.append(envelope("m1"), "user") as Receipt;
      expect(q.claim("svc")).not.toBeNull();
      const ref = { delivery_id: d1.delivery_id, envelope_sha256: d1.envelope_sha256, coordinator: A, target: B };
      expect(q.nextObservation("svc")).toEqual(ref);
      q.recordRecoveryFailure(ref, "svc");
      expect(
        q.settle(ref, { delivery_id: d1.delivery_id, envelope_sha256: d1.envelope_sha256, status: "UNKNOWN", reason: "NO_FINAL_EVIDENCE" }, "peer"),
      ).toBe("UNKNOWN");
      expect(observations(store)).toEqual([{ id: d1.delivery_id }]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
