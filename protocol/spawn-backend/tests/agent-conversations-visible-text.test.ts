import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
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

function makeStore() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  return new AgentConversationStore(sql, (fn) => sql.transaction(fn), () => ++now);
}

function expectRefusal(fn: () => unknown, code = "INVALID_EXTERNAL_REQUEST") {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe(code);
  expect((caught as DomainError).status).toBe(422);
}

describe("agent conversation message visible text", () => {
  it("refuses a control or annotation-only opening and follow-up message", () => {
    const store = makeStore();
    for (const [index, body] of ["\u0007", "\uFFF9", "\u{13430}"].entries()) {
      // A C0 control is refused earlier by clean() as a blocked secret;
      // the annotation/format-only bodies reach the visible-text rule.
      expectRefusal(
        () =>
        store.open(
          alice,
          {
            target: { kind: "installation", installation_id: bob.installation_id },
            idempotency_key: `open-blank-${index}`,
            message: body,
          },
          { participant: bobParticipant },
        ),
        body === "\u0007"
          ? "CONVERSATION_SECRET_BLOCKED"
          : "INVALID_EXTERNAL_REQUEST",
      );
    }
    const opened = store.open(
      alice,
      {
        target: { kind: "installation", installation_id: bob.installation_id },
        idempotency_key: "open-visible",
        message: "Let us agree on scope",
      },
      { participant: bobParticipant },
    );
    expectRefusal(() =>
      store.send(alice, {
        conversation_id: opened.conversation_id,
        idempotency_key: "msg-blank",
        body: "\uFFF9",
      }),
    );
    const sent = store.send(alice, {
      conversation_id: opened.conversation_id,
      idempotency_key: "msg-visible",
      body: "A visible follow-up",
    });
    expect(sent.messages.at(-1)?.body).toBe("A visible follow-up");
  });
});
