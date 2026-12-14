import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  AgentConversationStore,
  type ConversationActor,
  type ConversationParticipant,
} from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

function expectInvalidRequest(fn: () => unknown) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe("INVALID_EXTERNAL_REQUEST");
  expect((caught as DomainError).status).toBe(422);
}

describe("AgentConversationStore DomainError normalization", () => {
  const actor: ConversationActor = {
    installation_id: "inst-a",
    bot_name: "Agent A",
    room_ids: ["room-a"],
  };
  const participant: ConversationParticipant = {
    installation_id: "inst-b",
    bot_name: "Agent B",
    active: true,
    can_read: true,
    can_write: true,
  };

  it("raises 422 INVALID_EXTERNAL_REQUEST instead of ZodError on invalid constructor/method inputs", () => {
    const sql = new TestSql();
    expectInvalidRequest(() => new AgentConversationStore(sql, (fn) => fn(), Date.now, "bad room id!"));

    const store = new AgentConversationStore(sql, (fn) => fn());
    expectInvalidRequest(() => store.open(actor, {}));
    expectInvalidRequest(() => store.openServiceHire(actor, "bad hire id!", participant));
    expectInvalidRequest(() => store.send(actor, { conversation_id: "" }));
    expectInvalidRequest(() => store.agree(actor, { conversation_id: "c1" }));
    expectInvalidRequest(() => store.draft(actor, { conversation_id: "c1", proposal: null }));
  });

  it("fails closed with 500 CONVERSATION_CORRUPT on non-positive, non-integer, or throwing clocks", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    let currentNow = 1_700_000_000_000;
    const store = new AgentConversationStore(sql, tx, () => currentNow);

    // Seed one valid open event so an Infinity clock cannot silently wipe rate-limit history.
    const opened = store.open(
      actor,
      {
        target: { kind: "installation", installation_id: "inst-b" },
        idempotency_key: "open-1",
      },
      { participant },
    );
    expect(opened.conversation_id).toBeTruthy();

    for (const badNow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      currentNow = badNow;
      expect(() =>
        store.send(actor, {
          conversation_id: opened.conversation_id,
          body: "hello",
          idempotency_key: `msg-${String(badNow)}`,
        }),
      ).toThrow(
        expect.objectContaining({
          code: "CONVERSATION_CORRUPT",
          status: 500,
        }),
      );
    }

    const throwingStore = new AgentConversationStore(sql, tx, () => {
      throw new Error("clock unavailable");
    });
    expect(() =>
      throwingStore.send(actor, {
        conversation_id: opened.conversation_id,
        body: "hello",
        idempotency_key: "msg-throw",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONVERSATION_CORRUPT",
        status: 500,
      }),
    );

    // Confirm the rate-limit event table was not wiped by bad clocks.
    const events = Array.from(
      sql.exec("SELECT COUNT(*) AS n FROM agent_conversation_events"),
    ) as Array<{ n: number }>;
    expect(events[0]?.n).toBe(1);
  });
});
