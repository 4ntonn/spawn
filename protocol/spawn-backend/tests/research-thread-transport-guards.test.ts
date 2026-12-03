import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as wire from "../src/core/research-exchange.mjs";
import { ResearchThreadTransport } from "../src/core/research-thread-transport.mjs";

const sha256 = (s: string): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;

function makeEnvelope(expiresAtMs = 50_000) {
  const payload = {
    kind: "request",
    purpose: "research",
    question_sha256: sha256("question-1"),
    input: null,
    capability: null,
    budget: {
      mode: "external_self",
      payer_ref: "payer-1",
      cap_micro_usd: null,
      authorization_ref: null,
    },
    parent_thread: null,
  };
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
    source: { project_ref: "proj-a", room_ref: "room-a" },
    target: { project_ref: "proj-b", room_ref: "room-b" },
    actor: { principal_ref: "actor-a", installation_ref: null, agent_ref: null },
    message_id: "msg-1",
    thread_id: "thread-1",
    reply_to: null,
    sequence: 1,
    original_key: "orig-1",
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "dec-1",
      policy_sha256: sha256("pol-1"),
      purpose: "research",
      recipient: { project_ref: "proj-b", room_ref: "room-b" },
    },
    expires_at_ms: expiresAtMs,
    payload,
    payload_sha256: sha256(wire.canonicalJson(payload)),
  };
}

function makeTransport(clock: () => unknown) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const transport = new ResearchThreadTransport(
    sql as never,
    <T>(fn: () => T) => fn(),
    { project_ref: "proj-a", room_ref: "room-a" },
    wire,
    sha256,
    () => true,
    clock as () => number,
  );
  return { db, transport };
}

describe("research-thread-transport clock and delivery-id guards", () => {
  it("refuses invalid clocks in next() instead of breaking leases or blocking unexpired packets", () => {
    let nowVal: unknown = 1000;
    const { db, transport } = makeTransport(() => nowVal);
    try {
      const receipt = transport.append(makeEnvelope(50_000), "sub");
      // First lease succeeds at t=1000 (lease expires at t=31_000)
      const leased = transport.next("sub");
      expect(leased?.delivery_id).toBe(receipt.delivery_id);

      // Corrupt clocks must fail closed rather than bypassing lease due time or marking the packet blocked
      for (const badNow of [Number.POSITIVE_INFINITY, Number.NaN, -1, "2026-12-01"]) {
        nowVal = badNow;
        expect(() => transport.next("sub")).toThrow("RESEARCH_EXPIRED");
      }

      // Packet must still be leased (not blocked) once the clock is valid again
      nowVal = 2000;
      expect(transport.status(receipt.delivery_id, "sub").state).toBe("leased");
    } finally {
      db.close();
    }
  });

  it("refuses invalid delivery id arguments in next(subject, id) with RESEARCH_NOT_AUTHORIZED", () => {
    const { db, transport } = makeTransport(() => 1000);
    try {
      expect(() => transport.next("sub", {} as never)).toThrow("RESEARCH_NOT_AUTHORIZED");
      expect(() => transport.next("sub", "not-a-digest" as never)).toThrow("RESEARCH_NOT_AUTHORIZED");
      expect(() => transport.next("sub", 123 as never)).toThrow("RESEARCH_NOT_AUTHORIZED");
    } finally {
      db.close();
    }
  });

  it("refuses negative or non-integer clocks in append() and receive()", () => {
    let nowVal: unknown = -1;
    const { db, transport } = makeTransport(() => nowVal);
    try {
      expect(() => transport.append(makeEnvelope(1), "sub")).toThrow("RESEARCH_EXPIRED");
      nowVal = Number.NaN;
      expect(() => transport.append(makeEnvelope(50_000), "sub")).toThrow("RESEARCH_EXPIRED");

      // Valid append at t=1000, lease, then verify receive() fails closed on negative clock
      nowVal = 1000;
      const env = makeEnvelope(50_000);
      transport.append(env, "sub");
      const packet = transport.next("sub");

      const db2 = new DatabaseSync(":memory:");
      const sql2 = { exec: (q: string, ...p: unknown[]) => db2.prepare(q).all(...(p as never[])) };
      try {
        const receiver = new ResearchThreadTransport(
          sql2 as never,
          <T>(fn: () => T) => fn(),
          { project_ref: "proj-b", room_ref: "room-b" },
          wire,
          sha256,
          () => true,
          (() => -1) as () => number,
        );
        expect(() => receiver.receive(packet, "svc")).toThrow("RESEARCH_EXPIRED");
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });

  it("maps duplicate message_id in the same thread to RESEARCH_ORIGINAL_CONFLICT instead of a raw SQLite error", () => {
    const { db, transport } = makeTransport(() => 1000);
    try {
      const m1 = makeEnvelope(50_000);
      const r1 = transport.append(m1, "sub");
      transport.next("sub");
      transport.acknowledge(r1, "sub");

      const clarify2Payload = { kind: "clarify", text: "clarify-2" };
      const m2 = {
        ...m1,
        message_id: "msg-2",
        reply_to: "msg-1",
        sequence: 2,
        original_key: "orig-2",
        payload: clarify2Payload,
        payload_sha256: sha256(wire.canonicalJson(clarify2Payload)),
      };
      const r2 = transport.append(m2, "sub");
      transport.next("sub");
      transport.acknowledge(r2, "sub");

      const clarify3Payload = { kind: "clarify", text: "clarify-3" };
      const m3DuplicateId = {
        ...m1,
        message_id: "msg-1",
        reply_to: "msg-2",
        sequence: 3,
        original_key: "orig-3",
        payload: clarify3Payload,
        payload_sha256: sha256(wire.canonicalJson(clarify3Payload)),
      };

      expect(() => transport.append(m3DuplicateId, "sub")).toThrow("RESEARCH_ORIGINAL_CONFLICT");
    } finally {
      db.close();
    }
  });
});
