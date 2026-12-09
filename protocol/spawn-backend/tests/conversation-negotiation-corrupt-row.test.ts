import { describe, expect, it } from "vitest";
import {
  ConversationNegotiation,
  principalKey,
  type ConversationCapability,
  type NegotiationAccess,
  type NegotiationAction,
  type Principal,
} from "../src/core/conversation-negotiation.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";

type Subject = Readonly<{ handle: string }>;
const HOST = { project_ref: "conversation-host", room_ref: "host" };
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => {
  const s = Object.freeze({ handle: principalKey(p) });
  subjects.set(s, p);
  return s;
};
const sa = as(A);
const sb = as(B);

function openHost() {
  const store = new SqliteWorkbenchStore(":memory:", HOST, () => 1_800_000_000_000);
  const access: NegotiationAccess<Subject> = {
    identify: (s: Subject) => subjects.get(s) ?? null,
    authorize: (_cap: ConversationCapability, _action: NegotiationAction, _p: Principal, _id: string | null) => true,
  };
  const conv = new ConversationNegotiation<Subject>(store, access);
  conv.registerTarget({ target_ref: "room-a", visibility: "public", label: "Room A" }, sa);
  conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
  const opened = conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms: { purpose: "Plan one note" } }, sa);
  conv.join(opened.conversation_id, opened.terms_sha256, sb);
  return { store, conv, id: opened.conversation_id };
}

describe("conversation-negotiation corrupt stored thread and original rows", () => {
  it("reports null or non-principal entries in stored thread.parties as CONVERSATION_CORRUPT instead of TypeError", () => {
    const { store, conv, id } = openHost();
    try {
      const row = Array.from(store.sql.exec("SELECT body FROM conversation_threads_v1 WHERE id=?", id))[0] as { body: string };
      const body = JSON.parse(row.body);
      body.parties = [null, null];
      store.sql.exec("UPDATE conversation_threads_v1 SET body=? WHERE id=?", JSON.stringify(body), id);

      expect(() => conv.read(id, {}, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
      expect(() => conv.listConversations(sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("reports duplicate parties in stored thread.parties as CONVERSATION_CORRUPT instead of TypeError in draftProposal/request", () => {
    const { store, conv, id } = openHost();
    try {
      const msg = conv.send({ conversation_id: id, idempotency_key: "m1", body: "Hello" }, sa);
      conv.agree(id, msg.transcript_hash, sa);
      conv.agree(id, msg.transcript_hash, sb);

      const row = Array.from(store.sql.exec("SELECT body FROM conversation_threads_v1 WHERE id=?", id))[0] as { body: string };
      const body = JSON.parse(row.body);
      body.parties = [A, A];
      store.sql.exec("UPDATE conversation_threads_v1 SET body=? WHERE id=?", JSON.stringify(body), id);

      expect(() =>
        conv.draftProposal(
          {
            conversation_id: id,
            idempotency_key: "draft-1",
            transcript_hash: msg.transcript_hash,
            acknowledge_unconfirmed_counterparty: true,
            proposal: {
              title: "Note",
              summary: "Summary",
              deliverable: "One note",
              acceptance_criteria: ["Accurate"],
            },
          },
          sa,
        ),
      ).toThrow(/^CONVERSATION_CORRUPT$/);

      expect(() =>
        conv.request(
          {
            conversation_id: id,
            idempotency_key: "req-1",
            transcript_hash: msg.transcript_hash,
            scope: {
              title: "Note",
              deliverable: "One note",
              acceptance_criteria: ["Accurate"],
            },
          },
          sa,
        ),
      ).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("reports non-object and malformed stored original responses (including {}) as CONVERSATION_CORRUPT across replay paths", () => {
    for (const corruptResponse of ["null", "123", "[]", "\"bad\"", "{}"]) {
      const { store, conv, id } = openHost();
      try {
        conv.send({ conversation_id: id, idempotency_key: "send-1", body: "First" }, sa);
        store.sql.exec("UPDATE conversation_originals_v1 SET response=?", corruptResponse);

        expect(() =>
          conv.send({ conversation_id: id, idempotency_key: "send-1", body: "First" }, sa),
        ).toThrow(/^CONVERSATION_CORRUPT$/);
        expect(() =>
          conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms: { purpose: "Plan one note" } }, sa),
        ).toThrow(/^CONVERSATION_CORRUPT$/);
      } finally {
        store.close();
      }
    }

    const { store, conv, id } = openHost();
    try {
      const msg = conv.send({ conversation_id: id, idempotency_key: "m1", body: "Hello" }, sa);
      conv.agree(id, msg.transcript_hash, sa);
      conv.agree(id, msg.transcript_hash, sb);
      const draftReq = {
        conversation_id: id,
        idempotency_key: "draft-1",
        transcript_hash: msg.transcript_hash,
        acknowledge_unconfirmed_counterparty: true,
        proposal: {
          title: "Note",
          summary: "Summary",
          deliverable: "One note",
          acceptance_criteria: ["Accurate"],
        },
      };
      const workReq = {
        conversation_id: id,
        idempotency_key: "req-1",
        transcript_hash: msg.transcript_hash,
        scope: {
          title: "Note",
          deliverable: "One note",
          acceptance_criteria: ["Accurate"],
        },
      };
      conv.draftProposal(draftReq, sa);
      conv.request(workReq, sa);
      store.sql.exec("UPDATE conversation_originals_v1 SET response=?", "{}");

      expect(() => conv.draftProposal(draftReq, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
      expect(() => conv.request(workReq, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("keeps sound conversation reads, replays, drafts, and requests working", () => {
    const { store, conv, id } = openHost();
    try {
      const first = conv.send({ conversation_id: id, idempotency_key: "send-1", body: "First" }, sa);
      const replay = conv.send({ conversation_id: id, idempotency_key: "send-1", body: "First" }, sa);
      expect(replay).toEqual(first);
      expect(conv.read(id, {}, sa).counterpart).toEqual(B);
      expect(conv.listConversations(sa).items[0].counterpart).toEqual(B);
    } finally {
      store.close();
    }
  });
});
