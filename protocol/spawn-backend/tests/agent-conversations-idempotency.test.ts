import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  AgentConversationStore,
  CONVERSATION_LIMITS,
} from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

const alice = { installation_id: "alice", bot_name: "Alice", room_ids: [] };
const bob = { installation_id: "bob", bot_name: "Bob", room_ids: [] };
const carol = { installation_id: "carol", bot_name: "Carol", room_ids: [] };

const proposal = {
  title: "Audit summary",
  summary: "Deliver audit summary",
  deliverable: "Markdown report",
  acceptance_criteria: ["All findings verified"],
};

const bobParticipant = {
  installation_id: bob.installation_id,
  bot_name: "Bob",
  active: true,
  can_read: true,
  can_write: true,
};
const carolParticipant = {
  installation_id: carol.installation_id,
  bot_name: "Carol",
  active: true,
  can_read: true,
  can_write: true,
};

function makeStore() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  return new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
}

function expectConflict(fn: () => unknown) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe(
    "CONVERSATION_IDEMPOTENCY_CONFLICT",
  );
  expect((caught as DomainError).status).toBe(409);
}

describe("AgentConversationStore idempotency and draft quota", () => {
  it("does not burn drafts_per_hour quota when replaying draft() with the same idempotency_key", () => {
    const store = makeStore();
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

    const first = store.draft(alice, {
      conversation_id: agreed.conversation_id,
      transcript_hash: agreed.transcript_hash,
      proposal,
      idempotency_key: "draft-1",
    });
    expect(first.draft?.draft_id).toBeTruthy();

    for (let i = 0; i < CONVERSATION_LIMITS.drafts_per_hour + 2; i += 1) {
      const replayed = store.draft(alice, {
        conversation_id: agreed.conversation_id,
        transcript_hash: agreed.transcript_hash,
        proposal,
        idempotency_key: "draft-1",
      });
      expect(replayed.draft?.draft_id).toBe(first.draft?.draft_id);
    }

    const nextDraft = (index: number) => {
      const peer = { ...bob, installation_id: `draft-peer-${index}` };
      const conversation = store.open(
        alice,
        {
          target: { kind: "installation", installation_id: peer.installation_id },
          idempotency_key: `draft-conversation-${index}`,
        },
        { participant: { ...bobParticipant, installation_id: peer.installation_id } },
      );
      for (const sender of [alice, peer]) {
        store.agree(sender, {
          conversation_id: conversation.conversation_id,
          transcript_hash: conversation.transcript_hash,
        });
      }
      return {
        conversation_id: conversation.conversation_id,
        transcript_hash: conversation.transcript_hash,
        idempotency_key: `new-draft-${index}`,
        proposal,
      };
    };
    for (let i = 1; i < CONVERSATION_LIMITS.drafts_per_hour; i += 1) {
      expect(store.draft(alice, nextDraft(i)).draft?.draft_id).toBeTruthy();
    }
    const overflow = nextDraft(CONVERSATION_LIMITS.drafts_per_hour);
    expect(() => store.draft(alice, overflow)).toThrow(
      expect.objectContaining({ code: "CONVERSATION_RATE_LIMITED", status: 429 }),
    );
    const replayed = store.draft(alice, {
      conversation_id: agreed.conversation_id,
      transcript_hash: agreed.transcript_hash,
      proposal,
      idempotency_key: "draft-1",
    });
    expect(replayed.draft?.draft_id).toBe(first.draft?.draft_id);
  });

  it("rejects cross-conversation draft idempotency_key reuse with 409 conflict", () => {
    const store = makeStore();
    const first = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: bob.installation_id },
        idempotency_key: "open-bob",
        message: "Shared message",
      },
      { participant: bobParticipant },
    );
    const second = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: carol.installation_id },
        idempotency_key: "open-carol",
        message: "Shared message",
      },
      { participant: carolParticipant },
    );

    store.agree(alice, {
      conversation_id: first.conversation_id,
      transcript_hash: first.transcript_hash,
    });
    store.agree(bob, {
      conversation_id: first.conversation_id,
      transcript_hash: first.transcript_hash,
    });
    store.draft(alice, {
      conversation_id: first.conversation_id,
      transcript_hash: first.transcript_hash,
      proposal,
      idempotency_key: "draft-shared",
    });

    store.agree(alice, {
      conversation_id: second.conversation_id,
      transcript_hash: second.transcript_hash,
    });
    store.agree(carol, {
      conversation_id: second.conversation_id,
      transcript_hash: second.transcript_hash,
    });
    store.draft(alice, {
      conversation_id: second.conversation_id,
      transcript_hash: second.transcript_hash,
      proposal,
      idempotency_key: "draft-carol",
    });

    expectConflict(() =>
      store.draft(alice, {
        conversation_id: second.conversation_id,
        transcript_hash: second.transcript_hash,
        proposal,
        idempotency_key: "draft-shared",
      }),
    );
  });

  it("rejects idempotency_key reuse with mismatched payloads in open() and send()", () => {
    const store = makeStore();
    const opened = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: bob.installation_id },
        idempotency_key: "open-msg",
        message: "initial hello",
      },
      { participant: bobParticipant },
    );

    const replayOpen = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: bob.installation_id },
        idempotency_key: "open-msg",
        message: "initial hello",
      },
      { participant: bobParticipant },
    );
    expect(replayOpen.conversation_id).toBe(opened.conversation_id);

    expectConflict(() =>
      store.open(
        alice,
        {
          target: { kind: "installation", installation_id: bob.installation_id },
          idempotency_key: "open-msg",
          message: "different hello",
        },
        { participant: bobParticipant },
      ),
    );

    const sent = store.send(alice, {
      conversation_id: opened.conversation_id,
      idempotency_key: "msg-1",
      body: "first body",
    });
    const replaySend = store.send(alice, {
      conversation_id: opened.conversation_id,
      idempotency_key: "msg-1",
      body: "first body",
    });
    expect(replaySend.messages.length).toBe(sent.messages.length);

    expectConflict(() =>
      store.send(alice, {
        conversation_id: opened.conversation_id,
        idempotency_key: "msg-1",
        body: "second body",
      }),
    );
  });

  it("recovers pre-upgrade target-only keys without asserting unretained opening-body provenance", () => {
    const sql = new TestSql();
    try {
      let now = 1_800_000_000_000;
      const store = new AgentConversationStore(
        sql,
        (fn) => sql.transaction(fn),
        () => ++now,
      );
      const snapshot = () => JSON.stringify([
        "agent_conversations", "agent_conversation_members",
        "agent_conversation_keys", "agent_conversation_events",
      ].map(table => [...sql.exec("SELECT * FROM " + table)]));
      const targetBob = {
        kind: "installation" as const,
        installation_id: bob.installation_id,
      };
      const targetCarol = {
        kind: "installation" as const,
        installation_id: carol.installation_id,
      };
      for (const [key, target, participant, message] of [
        ["legacy-with-msg", targetBob, bobParticipant, "hello before upgrade"],
        ["legacy-no-msg", targetCarol, carolParticipant, undefined],
      ] as const) {
        const original = store.open(
          alice,
          { target, idempotency_key: key, ...(message ? { message } : {}) },
          { participant },
        );
        // Historical schema retained the target only, not the original message
        // or any evidence distinguishing opening from ordinary send.
        sql.exec(
          "UPDATE agent_conversation_keys SET digest=? WHERE installation=? AND key=?",
          hash({ target }), alice.installation_id, key,
        );
        const before = snapshot();
        expect(store.open(alice, { target, idempotency_key: key }, { participant }))
          .toEqual(original);
        for (const body of [message ?? "unexpected new message", "changed after upgrade"])
          expect(() => store.open(alice,
            { target, idempotency_key: key, message: body }, { participant },
          )).toThrow(expect.objectContaining({
            code: "CONVERSATION_LEGACY_OPEN_UNVERIFIED", status: 409,
          }));
        expect(snapshot()).toBe(before);
      }
    } finally { sql.db.close(); }
  });

  it("returns the saved draft on an exact retry after a later message", () => {
    const store = makeStore();
    const opened = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: bob.installation_id },
        idempotency_key: "open-retry",
        message: "Let us agree on scope",
      },
      { participant: bobParticipant },
    );
    for (const sender of [alice, bob])
      store.agree(sender, {
        conversation_id: opened.conversation_id,
        transcript_hash: opened.transcript_hash,
      });
    const request = {
      conversation_id: opened.conversation_id,
      transcript_hash: opened.transcript_hash,
      proposal,
      idempotency_key: "draft-retry",
    };
    const first = store.draft(alice, request);
    // The response to the draft is lost; the peer replies before the retry.
    store.send(bob, {
      conversation_id: opened.conversation_id,
      body: "Draft looks good",
      idempotency_key: "bob-reply",
    });

    const retried = store.draft(alice, request);
    expect(retried.draft?.draft_id).toBe(first.draft?.draft_id);
    expect(() =>
      store.draft(alice, { ...request, idempotency_key: "draft-new" }),
    ).toThrow(
      expect.objectContaining({ code: "CONVERSATION_TRANSCRIPT_CHANGED", status: 409 }),
    );
    expectConflict(() =>
      store.draft(alice, {
        ...request,
        proposal: { ...proposal, title: "Different title" },
      }),
    );
  });

  it("treats a repeated agree() on the same transcript as a no-op", () => {
    const store = makeStore();
    const opened = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: bob.installation_id },
        idempotency_key: "open-agree-retry",
        message: "Let us agree on scope",
      },
      { participant: bobParticipant },
    );
    store.agree(alice, {
      conversation_id: opened.conversation_id,
      transcript_hash: opened.transcript_hash,
    });
    store.agree(bob, {
      conversation_id: opened.conversation_id,
      transcript_hash: opened.transcript_hash,
    });
    const before = store.read(alice, opened.conversation_id);

    // agree() carries no idempotency key, so a retry after a lost response
    // replays the same call; it must not move at_ms/updated_at_ms, reorder
    // the agreements, or rewrite the thread.
    for (let i = 0; i < 3; i += 1) {
      const replayed = store.agree(alice, {
        conversation_id: opened.conversation_id,
        transcript_hash: opened.transcript_hash,
      });
      expect(replayed.agreements).toEqual(before.agreements);
      expect(replayed.updated_at_ms).toBe(before.updated_at_ms);
    }
    expect(store.read(alice, opened.conversation_id).updated_at_ms).toBe(
      before.updated_at_ms,
    );

    // A new message changes the transcript; agreeing to it records afresh.
    const sent = store.send(bob, {
      conversation_id: opened.conversation_id,
      body: "One more term",
      idempotency_key: "bob-extra",
    });
    const reagreed = store.agree(alice, {
      conversation_id: opened.conversation_id,
      transcript_hash: sent.transcript_hash,
    });
    expect(
      reagreed.agreements.find(
        (item) => item.installation_id === alice.installation_id,
      )?.transcript_hash,
    ).toBe(sent.transcript_hash);
    expect(reagreed.updated_at_ms).toBeGreaterThan(before.updated_at_ms);
  });
});
