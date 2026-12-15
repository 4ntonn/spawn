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
  return { store, conv, id: opened.conversation_id, termsSha256: opened.terms_sha256 };
}

describe("conversation-negotiation stored terms binding", () => {
  it("reports stored terms that do not hash to terms_sha256 as CONVERSATION_CORRUPT", () => {
    const { store, conv, id, termsSha256 } = openHost();
    try {
      expect(conv.join(id, termsSha256, sb)).toMatchObject({ state: "active" });
      const row = Array.from(
        store.sql.exec("SELECT body FROM conversation_threads_v1 WHERE id=?", id),
      )[0] as { body: string };
      const body = JSON.parse(row.body);
      body.terms = { purpose: "Plan something else entirely" };
      store.sql.exec(
        "UPDATE conversation_threads_v1 SET body=? WHERE id=?",
        JSON.stringify(body),
        id,
      );
      expect(() => conv.read(id, {}, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
      expect(() => conv.listConversations(sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("reports missing stored terms as CONVERSATION_CORRUPT instead of returning them", () => {
    const { store, conv, id } = openHost();
    try {
      const row = Array.from(
        store.sql.exec("SELECT body FROM conversation_threads_v1 WHERE id=?", id),
      )[0] as { body: string };
      const body = JSON.parse(row.body);
      delete body.terms;
      store.sql.exec(
        "UPDATE conversation_threads_v1 SET body=? WHERE id=?",
        JSON.stringify(body),
        id,
      );
      expect(() => conv.listConversations(sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });
});
