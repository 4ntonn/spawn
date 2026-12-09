import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

// An installation-to-installation draft is labelled "both_installations".
// That label must mean both installations agreed to the drafted transcript,
// whichever of the two saves the draft.
const alice = { installation_id: "alice", bot_name: "Alice", room_ids: [] };
const bob = { installation_id: "bob", bot_name: "Bob", room_ids: [] };
const peer = (installation_id: string) => ({
  installation_id,
  bot_name: installation_id,
  active: true,
  can_read: true,
  can_write: true,
});
const proposal = {
  title: "Audit",
  summary: "Deliver audit",
  deliverable: "Report",
  acceptance_criteria: ["Verified"],
  proposed_micro_usdc: "5000000",
};

function fixture() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  // Alice opens a thread to Bob without an opening message; Bob writes first.
  const opened = store.open(
    alice,
    { idempotency_key: "open", target: { kind: "installation", installation_id: "bob" } },
    { participant: peer("bob") },
  );
  const sent = store.send(bob, {
    conversation_id: opened.conversation_id,
    idempotency_key: "m1",
    body: "I will do it for 5 USDC",
  });
  const draft = (actor: typeof alice, extra: Record<string, unknown> = {}) =>
    store.draft(actor, {
      conversation_id: opened.conversation_id,
      idempotency_key: "draft",
      transcript_hash: sent.transcript_hash,
      proposal,
      ...extra,
    });
  const agree = (actor: typeof alice) =>
    store.agree(actor, {
      conversation_id: opened.conversation_id,
      transcript_hash: sent.transcript_hash,
    });
  return { store, opened, draft, agree };
}

function code(fn: () => unknown) {
  try {
    fn();
    return "OK";
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
}

describe("installation conversation draft counterparty", () => {
  it("refuses a target's draft until the opener agreed", () => {
    const f = fixture();
    f.agree(bob);
    expect(code(() => f.draft(bob))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
    expect(
      code(() => f.draft(bob, { acknowledge_unconfirmed_counterparty: true })),
    ).toBe("CONVERSATION_AGREEMENT_REQUIRED");
    expect(f.store.read(bob, f.opened.conversation_id).draft).toBeNull();
  });

  it("labels a target's draft both_installations after both agreed", () => {
    const f = fixture();
    f.agree(bob);
    f.agree(alice);
    const saved = f.draft(bob);
    expect(saved.draft?.agreement).toBe("both_installations");
    expect(saved.draft?.created_by_installation_id).toBe("bob");
  });

  it("still refuses the opener's draft until the target agreed", () => {
    const f = fixture();
    expect(code(() => f.draft(alice))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
    f.agree(alice);
    expect(code(() => f.draft(alice))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
    f.agree(bob);
    expect(f.draft(alice).draft?.agreement).toBe("both_installations");
  });
});
