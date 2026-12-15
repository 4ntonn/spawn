import { describe, expect, it } from "vitest";
import {
  AgentConversationStore,
  type ConversationActor,
  type ConversationParticipant,
} from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

describe("stored agent conversation rows", () => {
  it("refuses a stored message sequence or clock that cannot have been written", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    const store = new AgentConversationStore(sql, tx, () => 1_700_000_000_000);
    const actor: ConversationActor = {
      installation_id: "inst-a",
      bot_name: "Agent A",
      room_ids: [],
    };
    const participant: ConversationParticipant = {
      installation_id: "inst-b",
      bot_name: "Agent B",
      active: true,
      can_read: true,
      can_write: true,
    };
    const opened = store.open(
      actor,
      {
        target: { kind: "installation", installation_id: "inst-b" },
        idempotency_key: "open-1",
        message: "hello",
      },
      { participant },
    );
    expect(store.read(actor, opened.conversation_id).messages).toHaveLength(1);
    const rows = Array.from(
      sql.exec("SELECT body FROM agent_conversations WHERE id=?", opened.conversation_id),
    ) as Array<{ body: string }>;
    const stored = JSON.parse(rows[0]!.body);
    stored.messages[0].seq = 7;
    sql.exec(
      "UPDATE agent_conversations SET body=? WHERE id=?",
      JSON.stringify(stored),
      opened.conversation_id,
    );
    expect(() => store.read(actor, opened.conversation_id)).toThrow(
      expect.objectContaining({ code: "CONVERSATION_CORRUPT", status: 500 }),
    );
    stored.messages[0].seq = 1;
    stored.updated_at_ms = stored.created_at_ms - 1;
    sql.exec(
      "UPDATE agent_conversations SET body=? WHERE id=?",
      JSON.stringify(stored),
      opened.conversation_id,
    );
    expect(() => store.read(actor, opened.conversation_id)).toThrow(
      expect.objectContaining({ code: "CONVERSATION_CORRUPT", status: 500 }),
    );
  });
});
