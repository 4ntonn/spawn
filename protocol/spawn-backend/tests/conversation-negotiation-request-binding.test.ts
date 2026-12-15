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

function openRequest() {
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
  const msg = conv.send({ conversation_id: opened.conversation_id, idempotency_key: "m1", body: "Hello" }, sa);
  conv.agree(opened.conversation_id, msg.transcript_hash, sa);
  conv.agree(opened.conversation_id, msg.transcript_hash, sb);
  const req = conv.request(
    {
      conversation_id: opened.conversation_id,
      idempotency_key: "req-1",
      transcript_hash: msg.transcript_hash,
      scope: { title: "Note", deliverable: "One note", acceptance_criteria: ["Accurate"] },
    },
    sa,
  );
  return { store, conv, requestId: req.request_id };
}

function tamper(store: SqliteWorkbenchStore, mutate: (body: Record<string, any>) => void) {
  const row = Array.from(store.sql.exec("SELECT body FROM conversation_requests_v1"))[0] as { body: string };
  const body = JSON.parse(row.body);
  mutate(body);
  store.sql.exec("UPDATE conversation_requests_v1 SET body=?", JSON.stringify(body));
}

describe("conversation-negotiation stored request binding", () => {
  it("reports a request naming a non-party responder as CONVERSATION_CORRUPT", () => {
    const { store, conv, requestId } = openRequest();
    try {
      expect(conv.requestStatus(requestId, sa)).toMatchObject({ state: "requested" });
      tamper(store, (body) => {
        body.responder = { project_ref: "project-c", installation_ref: "inst-c" };
      });
      expect(() => conv.requestStatus(requestId, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("reports a scope rewritten under its original scope digest as CONVERSATION_CORRUPT", () => {
    const { store, conv, requestId } = openRequest();
    try {
      tamper(store, (body) => {
        body.scope = { ...body.scope, deliverable: "Something else entirely" };
      });
      expect(() => conv.requestStatus(requestId, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("reports a submitted result that does not hash to its result digest as CONVERSATION_CORRUPT", () => {
    const { store, conv, requestId } = openRequest();
    try {
      const submitted = conv.submitResult(requestId, "The note", sb);
      expect(conv.requestStatus(requestId, sa)).toMatchObject({
        state: "submitted",
        result: "The note",
        result_sha256: submitted.result_sha256,
      });
      tamper(store, (body) => {
        body.result = "A different note";
      });
      expect(() => conv.requestStatus(requestId, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
      expect(() => conv.acceptResult(requestId, submitted.result_sha256, sa)).toThrow(
        /^CONVERSATION_CORRUPT$/,
      );
    } finally {
      store.close();
    }
  });
});
