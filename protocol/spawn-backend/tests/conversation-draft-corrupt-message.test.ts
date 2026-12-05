import { describe, expect, it } from "vitest";
import {
  ConversationNegotiation,
  principalKey,
  type ConversationCapability,
  type NegotiationAction,
  type Principal,
} from "../src/core/conversation-negotiation.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";

// conversation-negotiation.md lists CONVERSATION_CORRUPT for a damaged stored
// row. read() already reports a damaged message that way. draftProposal looks
// up who wrote in the thread with json_extract, which throws SQLite's own
// "malformed JSON" on a message body that is not JSON.
type Subject = Readonly<{ handle: string }>;
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => {
  const s = Object.freeze({ handle: principalKey(p) });
  subjects.set(s, p);
  return s;
};
const sa = as(A), sb = as(B);
const access = {
  identify: (s: Subject) => subjects.get(s) ?? null,
  authorize: (_c: ConversationCapability, _a: NegotiationAction, _p: Principal, _id: string | null) => true,
};
const proposal = { title: "Note", summary: "One paragraph", deliverable: "A note", acceptance_criteria: ["Cites the transcript"] };

function agreedThread() {
  const store = new SqliteWorkbenchStore(":memory:", { project_ref: "conversation-host", room_ref: "host" }, () => 1_800_000_000_000);
  const conv = new ConversationNegotiation<Subject>(store, access);
  conv.registerTarget({ target_ref: "room-a", visibility: "public", label: "Room A" }, sa);
  conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
  const opened = conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms: { purpose: "Plan a note" } }, sa);
  const id = opened.conversation_id;
  conv.join(id, opened.terms_sha256, sb);
  conv.send({ conversation_id: id, idempotency_key: "m1", body: "Shall we?" }, sa);
  const m2 = conv.send({ conversation_id: id, idempotency_key: "m1", body: "Yes." }, sb);
  conv.agree(id, m2.transcript_hash, sa);
  conv.agree(id, m2.transcript_hash, sb);
  return { store, conv, id, transcript_hash: m2.transcript_hash };
}
function errorOf(fn: () => unknown): string {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(Error); return (e as Error).message; }
  throw Error("expected a refusal");
}

describe("draftProposal over a damaged stored message", () => {
  for (const [name, body] of [["truncated", '{"seq":1,"author":{"project_ref":"project-a"'], ["not JSON", "not json"]] as const) {
    it(`refuses a ${name} message body with CONVERSATION_CORRUPT`, () => {
      const { store, conv, id, transcript_hash } = agreedThread();
      try {
        store.sql.exec("UPDATE conversation_messages_v1 SET body=? WHERE conversation_id=? AND seq=2", body, id);
        expect(errorOf(() => conv.read(id, {}, sa))).toBe("CONVERSATION_CORRUPT");
        expect(errorOf(() => conv.draftProposal({ conversation_id: id, idempotency_key: "d1", transcript_hash, proposal }, sa))).toBe("CONVERSATION_CORRUPT");
        // Nothing was stored for the refused draft.
        expect(Array.from(store.sql.exec("SELECT count(*) n FROM conversation_drafts_v1"))[0]).toEqual({ n: 0 });
      } finally { store.close(); }
    });
  }

  it("still saves the draft when every stored message is intact", () => {
    const { store, conv, id, transcript_hash } = agreedThread();
    try {
      expect(conv.draftProposal({ conversation_id: id, idempotency_key: "d1", transcript_hash, proposal }, sa)).toMatchObject({ state: "draft", unconfirmed_counterparty: false });
    } finally { store.close(); }
  });
});
