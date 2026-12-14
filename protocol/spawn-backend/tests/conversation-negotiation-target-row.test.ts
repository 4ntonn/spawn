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
  return { store, conv };
}

function corruptTarget(store: SqliteWorkbenchStore, ref: string, mutate: (body: Record<string, unknown>) => void) {
  const row = Array.from(store.sql.exec("SELECT body FROM conversation_targets_v1 WHERE target_ref=?", ref))[0] as { body: string };
  const body = JSON.parse(row.body);
  mutate(body);
  store.sql.exec("UPDATE conversation_targets_v1 SET body=? WHERE target_ref=?", JSON.stringify(body), ref);
}

describe("conversation-negotiation corrupt stored target rows", () => {
  it("reports an unknown stored visibility as CONVERSATION_CORRUPT instead of silently skipping the target", () => {
    const { store, conv } = openHost();
    try {
      corruptTarget(store, "room-b", (body) => { body.visibility = "publc"; });
      expect(() => conv.listTargets(sa)).toThrow(/^CONVERSATION_CORRUPT$/);
    } finally {
      store.close();
    }
  });

  it("reports a stored label registerTarget would refuse as CONVERSATION_CORRUPT instead of listing it", () => {
    for (const label of [42, "   ", "Room\u202eB", "x".repeat(101)]) {
      const { store, conv } = openHost();
      try {
        corruptTarget(store, "room-b", (body) => { body.label = label; });
        expect(() => conv.listTargets(sa)).toThrow(/^CONVERSATION_CORRUPT$/);
        expect(() => conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms: { purpose: "Plan one note" } }, sa)).toThrow(/^CONVERSATION_CORRUPT$/);
      } finally {
        store.close();
      }
    }
  });

  it("keeps sound public targets listed", () => {
    const { store, conv } = openHost();
    try {
      expect(conv.listTargets(sa)).toEqual({
        targets: [
          { target_ref: "room-a", label: "Room A" },
          { target_ref: "room-b", label: "Room B" },
        ],
        next: null,
      });
    } finally {
      store.close();
    }
  });
});
