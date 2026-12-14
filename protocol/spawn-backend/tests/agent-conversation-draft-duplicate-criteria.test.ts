import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  AgentConversationStore,
  conversationDraftSchema,
} from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

const alice = { installation_id: "alice", bot_name: "Alice", room_ids: [] };
const bob = { installation_id: "bob", bot_name: "Bob", room_ids: [] };
const bobParticipant = {
  installation_id: bob.installation_id,
  bot_name: "Bob",
  active: true,
  can_read: true,
  can_write: true,
};
const proposal = (acceptance_criteria: string[]) => ({
  title: "Build it",
  summary: "Summary",
  deliverable: "Deliverable",
  acceptance_criteria,
});

function makeAgreed() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  const opened = store.open(
    alice,
    {
      target: { kind: "installation", installation_id: bob.installation_id },
      idempotency_key: "open-1",
      message: "Let us agree on scope",
    },
    { participant: bobParticipant },
  );
  store.agree(alice, {
    conversation_id: opened.conversation_id,
    transcript_hash: opened.transcript_hash,
  });
  const agreed = store.agree(bob, {
    conversation_id: opened.conversation_id,
    transcript_hash: opened.transcript_hash,
  });
  return { sql, store, agreed };
}

describe("conversation draft acceptance criteria", () => {
  it("refuses a fresh draft listing one criterion twice, however respelled", () => {
    for (const criteria of [
      ["Tests pass", "Tests pass"],
      ["Tests pass", "  Tests pass  "],
      ["Tests pass", "Tests  pass"],
      ["Tests pass", "Tests\tpass"],
      ["Tests pass", "Tests\u200bpass"],
      ["Tests pass", "\uFF34ests pass"],
    ]) {
      const { store, agreed } = makeAgreed();
      expect(() =>
        store.draft(alice, {
          conversation_id: agreed.conversation_id,
          transcript_hash: agreed.transcript_hash,
          proposal: proposal(criteria),
          idempotency_key: "draft-1",
        }),
      ).toThrow(
        expect.objectContaining({
          code: "INVALID_EXTERNAL_REQUEST",
          status: 422,
        }),
      );
    }
    const { store, agreed } = makeAgreed();
    const created = store.draft(alice, {
      conversation_id: agreed.conversation_id,
      transcript_hash: agreed.transcript_hash,
      proposal: proposal(["Tests pass", "Docs updated"]),
      idempotency_key: "draft-1",
    });
    expect(created.draft?.draft_id).toBeTruthy();
  });

  it("keeps the schema compatible with retained requests", () => {
    // Parsing must let a retained duplicate-criteria draft through to
    // the replay check; creation-time refusal lives in draft().
    expect(
      conversationDraftSchema.safeParse({
        conversation_id: "conv_1",
        idempotency_key: "key-1",
        transcript_hash: `sha256:${"a".repeat(64)}`,
        proposal: proposal(["Tests pass", "Tests pass"]),
      }).success,
    ).toBe(true);
  });

  it("preserves distinct quantities and script positions instead of collapsing their meaning", () => {
    for (const criteria of [["Measure 1½", "Measure 11/2"], ["Use x²", "Use x2"], ["Use x²", "Use x₂"], ["Case A", "Case a"]]) {
      const { store, agreed } = makeAgreed();
      const created = store.draft(alice, {
        conversation_id: agreed.conversation_id,
        transcript_hash: agreed.transcript_hash,
        proposal: proposal(criteria),
        idempotency_key: "draft-quantities",
      });
      expect(created.draft?.proposal.acceptance_criteria).toEqual(criteria);
    }
  });

  it("preserves joiners and notation-bearing spellings verbatim", () => {
    for (const criteria of [
      ["Render a\u200db", "Render ab"],
      ["Render a\u200cb", "Render ab"],
      ["Render H\u2082O", "Render H2O"],
      ["Measure ½", "Measure 1/2"],
      ["Measure ①½", "Measure 1½"],
      ["Measure 1️⃣½", "Measure 1½"],
    ]) {
      const { store, agreed } = makeAgreed();
      const created = store.draft(alice, {
        conversation_id: agreed.conversation_id,
        transcript_hash: agreed.transcript_hash,
        proposal: proposal(criteria),
        idempotency_key: "draft-notation",
      });
      expect(created.draft?.proposal.acceptance_criteria).toEqual(criteria);
    }
  });

  it("replays a retained duplicate-criteria draft and conflicts on a changed body", () => {
    const { sql, store, agreed } = makeAgreed();
    const first = store.draft(alice, {
      conversation_id: agreed.conversation_id,
      transcript_hash: agreed.transcript_hash,
      proposal: proposal(["Tests pass", "Docs updated"]),
      idempotency_key: "draft-1",
    });
    // As if the draft had been saved with repeated criteria before the
    // creation-time rule: rewrite the stored proposal and key digest.
    const retained = proposal(["Tests pass", "Tests pass"]);
    const row = [
      ...sql.exec<{ body: string }>(
        "SELECT body FROM agent_conversations WHERE id=?",
        agreed.conversation_id,
      ),
    ][0];
    const stored = JSON.parse(row.body);
    stored.draft.proposal = retained;
    sql.exec(
      "UPDATE agent_conversations SET body=? WHERE id=?",
      JSON.stringify(stored),
      agreed.conversation_id,
    );
    sql.exec(
      "UPDATE agent_conversation_keys SET digest=? WHERE installation=? AND key=?",
      hash({ transcript_hash: agreed.transcript_hash, proposal: retained }),
      alice.installation_id,
      "draft-1",
    );
    const replayed = store.draft(alice, {
      conversation_id: agreed.conversation_id,
      transcript_hash: agreed.transcript_hash,
      proposal: retained,
      idempotency_key: "draft-1",
    });
    expect(replayed.draft?.draft_id).toBe(first.draft?.draft_id);
    let caught: unknown;
    try {
      store.draft(alice, {
        conversation_id: agreed.conversation_id,
        transcript_hash: agreed.transcript_hash,
        proposal: proposal(["Tests pass", "Changed criterion"]),
        idempotency_key: "draft-1",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe(
      "CONVERSATION_IDEMPOTENCY_CONFLICT",
    );
    expect((caught as DomainError).status).toBe(409);
  });
});
