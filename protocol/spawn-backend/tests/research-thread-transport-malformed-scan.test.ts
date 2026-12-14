import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as wire from "../src/core/research-exchange.mjs";
import { ResearchThreadTransport } from "../src/core/research-thread-transport.mjs";

const sha256 = (s: string): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;
const D = sha256("synthetic");
const source = { project_ref: "proj-a", room_ref: "room-a" };
const target = { project_ref: "proj-b", room_ref: "room-b" };
const specialist = { project_ref: "proj-c", room_ref: "room-c" };

function makeEnvelope(
  from: typeof source,
  to: typeof source,
  thread: string,
  sequence: number,
  replyTo: string | null,
  payload: Record<string, unknown>,
  purpose?: string,
) {
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
    source: from,
    target: to,
    actor: { principal_ref: from.room_ref, installation_ref: null, agent_ref: null },
    message_id: `${thread}-${sequence}`,
    thread_id: thread,
    reply_to: replyTo,
    sequence,
    original_key: `${thread}-orig-${sequence}`,
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "dec-1",
      policy_sha256: D,
      purpose: purpose ?? (payload.kind === "request" ? payload.purpose : "research"),
      recipient: to,
    },
    expires_at_ms: 1_000_000,
    payload,
    payload_sha256: sha256(wire.canonicalJson(payload)),
  };
}

const request = (thread = "thread-1", parent: string | null = null) =>
  makeEnvelope(source, parent ? specialist : target, thread, 1, null, {
    kind: "request",
    purpose: parent ? "specialist" : "research",
    question_sha256: D,
    input: null,
    capability: parent
      ? { capability_id: "check", revision: 1, descriptor_sha256: D }
      : null,
    budget: {
      mode: "external_self",
      payer_ref: "payer-1",
      cap_micro_usd: null,
      authorization_ref: null,
    },
    parent_thread: parent,
  });

function makeTransport(scope = source) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const transport = new ResearchThreadTransport(
    sql as never,
    <T>(fn: () => T) => fn(),
    scope,
    wire,
    sha256,
    () => true,
    () => 1000,
  );
  return { db, transport };
}

function deliver(
  sender: ReturnType<typeof makeTransport>,
  recipient: ReturnType<typeof makeTransport>,
  envelope: ReturnType<typeof makeEnvelope>,
) {
  const receipt = sender.transport.append(envelope, "sub");
  const packet = sender.transport.next("sub");
  const ack = recipient.transport.receive(packet, "sub");
  sender.transport.acknowledge(ack, "sub");
  return receipt;
}

describe("research-thread-transport retained-row scans", () => {
  it("refuses a corrupt last inbox packet as RESEARCH_PACKET on the next receive", () => {
    const sender = makeTransport();
    const recipient = makeTransport(target);
    try {
      deliver(sender, recipient, request());
      recipient.db.prepare("UPDATE research_inbox_v1 SET packet='{not valid json'").run();
      const cancel = makeEnvelope(source, target, "thread-1", 2, "thread-1-1", {
        kind: "cancel",
        reason: "Stop",
      });
      sender.transport.append(cancel, "sub");
      const packet = sender.transport.next("sub");
      expect(() => recipient.transport.receive(packet, "sub")).toThrow("RESEARCH_PACKET");
    } finally {
      sender.db.close();
      recipient.db.close();
    }
  });

  it("refuses a corrupt sibling thread row as RESEARCH_THREAD_CORRUPT on a specialist append", () => {
    const { db, transport } = makeTransport();
    try {
      transport.append(request("root"), "sub");
      const ns = JSON.stringify([source.project_ref, source.room_ref]);
      db.prepare("INSERT INTO research_thread_v1(ns,thread,body) VALUES(?,?,?)")
        .run(ns, "sibling", "{not valid json");
      expect(() => transport.append(request("sub", "root"), "sub"))
        .toThrow("RESEARCH_THREAD_CORRUPT");
    } finally {
      db.close();
    }
  });

  it("still admits a specialist child beside sound sibling threads", () => {
    const { db, transport } = makeTransport();
    try {
      transport.append(request("root"), "sub");
      const receipt = transport.append(request("sub", "root"), "sub");
      expect(transport.status(receipt.delivery_id, "sub").state).toBe("queued");
    } finally {
      db.close();
    }
  });

  it("refuses a corrupt retained packet as RESEARCH_PACKET on a review selection", () => {
    const reviewer = makeTransport();
    const author = makeTransport(target);
    try {
      const root = makeEnvelope(source, target, "review-1", 1, null, {
        kind: "request",
        purpose: "review",
        question_sha256: D,
        input: { kind: "file", manifest_ref: "m", manifest_sha256: D, artifact_ref: "f", sha256: D, size_bytes: 10 },
        capability: null,
        budget: {
          mode: "external_self",
          payer_ref: "payer-1",
          cap_micro_usd: null,
          authorization_ref: null,
        },
        parent_thread: null,
      });
      deliver(reviewer, author, root);
      const accept = makeEnvelope(target, source, "review-1", 2, "review-1-1", {
        kind: "accept",
        reason: "Review only",
      }, "review");
      deliver(reviewer, reviewer, accept);
      reviewer.db
        .prepare("UPDATE research_outbox_v1 SET packet='{not valid json' WHERE seq=1")
        .run();
      const selection = makeEnvelope(source, target, "review-1", 3, "review-1-2", {
        kind: "review_request",
        candidate_sha256: D,
      }, "review");
      expect(() => reviewer.transport.append(selection, "sub")).toThrow("RESEARCH_PACKET");
    } finally {
      reviewer.db.close();
      author.db.close();
    }
  });

  it("still selects a review beside sound retained packets", () => {
    const reviewer = makeTransport();
    const author = makeTransport(target);
    try {
      const root = makeEnvelope(source, target, "review-1", 1, null, {
        kind: "request",
        purpose: "review",
        question_sha256: D,
        input: { kind: "file", manifest_ref: "m", manifest_sha256: D, artifact_ref: "f", sha256: D, size_bytes: 10 },
        capability: null,
        budget: {
          mode: "external_self",
          payer_ref: "payer-1",
          cap_micro_usd: null,
          authorization_ref: null,
        },
        parent_thread: null,
      });
      deliver(reviewer, author, root);
      const accept = makeEnvelope(target, source, "review-1", 2, "review-1-1", {
        kind: "accept",
        reason: "Review only",
      }, "review");
      deliver(reviewer, reviewer, accept);
      const selection = makeEnvelope(source, target, "review-1", 3, "review-1-2", {
        kind: "review_request",
        candidate_sha256: D,
      }, "review");
      const receipt = reviewer.transport.append(selection, "sub");
      expect(reviewer.transport.status(receipt.delivery_id, "sub").state).toBe("queued");
    } finally {
      reviewer.db.close();
      author.db.close();
    }
  });
});
