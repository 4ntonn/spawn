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
});
