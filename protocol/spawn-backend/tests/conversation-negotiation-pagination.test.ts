import { describe, expect, it } from "vitest";
import {
  ConversationNegotiation,
  principalKey,
  type NegotiationAccess,
  type Principal,
} from "../src/core/conversation-negotiation.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";

type Subject = Readonly<{ handle: string }>;
const HOST = { project_ref: "conversation-host", room_ref: "host" };
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const C: Principal = { project_ref: "project-c", installation_ref: "inst-c" };
const D: Principal = { project_ref: "project-d", installation_ref: "inst-d" };

const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => {
  const s = Object.freeze({ handle: principalKey(p) });
  subjects.set(s, p);
  return s;
};
const sa = as(A), sb = as(B), sc = as(C), sd = as(D);

const access: NegotiationAccess<Subject> = {
  identify: (s) => subjects.get(s) ?? null,
  authorize: () => true,
};

const terms = { purpose: "Coordinate pagination test" };

function setupThree() {
  let clock = 1_800_000_000_000;
  const store = new SqliteWorkbenchStore(":memory:", HOST, () => ++clock);
  const conv = new ConversationNegotiation<Subject>(store, access);
  conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
  conv.registerTarget({ target_ref: "room-c", visibility: "public", label: "Room C" }, sc);
  conv.registerTarget({ target_ref: "room-d", visibility: "public", label: "Room D" }, sd);
  const ids = [
    conv.open({ idempotency_key: "o-b", target_ref: "room-b", terms }, sa).conversation_id,
    conv.open({ idempotency_key: "o-c", target_ref: "room-c", terms }, sa).conversation_id,
    conv.open({ idempotency_key: "o-d", target_ref: "room-d", terms }, sa).conversation_id,
  ].sort();
  return { store, conv, ids };
}

describe("ConversationNegotiation.listConversations pagination with left memberships", () => {
  it("skips leading left memberships instead of returning empty or under-filled pages", () => {
    const { store, conv, ids } = setupThree();
    try {
      const [c1, c2, c3] = ids;
      conv.leave(c1, sa);

      const page1 = conv.listConversations(sa, { limit: 1 });
      expect(page1.items.map((i) => i.conversation_id)).toEqual([c2]);
      expect(page1.next).toBe(c2);

      const page2 = conv.listConversations(sa, { after: page1.next!, limit: 1 });
      expect(page2.items.map((i) => i.conversation_id)).toEqual([c3]);
      expect(page2.next).toBeNull();
    } finally {
      store.close();
    }
  });

  it("returns next: null when only left memberships follow a full page", () => {
    const { store, conv, ids } = setupThree();
    try {
      const [c1, c2, c3] = ids;
      conv.leave(c3, sa);

      const page = conv.listConversations(sa, { limit: 2 });
      expect(page.items.map((i) => i.conversation_id)).toEqual([c1, c2]);
      expect(page.next).toBeNull();
    } finally {
      store.close();
    }
  });
});
