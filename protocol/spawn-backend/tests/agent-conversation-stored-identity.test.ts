import { describe, expect, it } from "vitest";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

const actor = (id: string) => ({
  installation_id: id,
  bot_name: id,
  room_ids: [] as string[],
});
const participant = (id: string) => ({
  installation_id: id,
  bot_name: id,
  active: true,
  can_read: true,
  can_write: true,
});
const corrupt = expect.objectContaining({
  code: "CONVERSATION_CORRUPT",
  status: 500,
});

function makeStore() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  return { sql, store };
}

function openThread(
  store: AgentConversationStore,
  from: string,
  to: string,
  key: string,
  message: string,
) {
  return store.open(
    actor(from),
    {
      target: { kind: "installation", installation_id: to },
      idempotency_key: key,
      message,
    },
    { participant: participant(to) },
  );
}

describe("agent conversation stored body identity", () => {
  it("refuses a body swapped in from another conversation row", () => {
    const { sql, store } = makeStore();
    const first = openThread(store, "alice", "bob", "open-1", "alice to bob");
    const second = openThread(store, "carol", "dave", "open-2", "carol to dave");
    // Intact rows read back as themselves.
    expect(store.read(actor("alice"), first.conversation_id).opened_by)
      .toEqual({ installation_id: "alice", bot_name: "alice" });
    const bodies = sql.db
      .prepare("SELECT id, body FROM agent_conversations ORDER BY id")
      .all() as { id: string; body: string }[];
    const byId = new Map(bodies.map((row) => [row.id, row.body]));
    // Swap only the bodies; id/pair_key/room_id/updated stay with their row.
    sql.db
      .prepare("UPDATE agent_conversations SET body=? WHERE id=?")
      .run(byId.get(second.conversation_id)!, first.conversation_id);
    sql.db
      .prepare("UPDATE agent_conversations SET body=? WHERE id=?")
      .run(byId.get(first.conversation_id)!, second.conversation_id);
    // The exact open retry must not hand alice carol's thread.
    expect(() =>
      openThread(store, "alice", "bob", "open-1", "alice to bob"),
    ).toThrow(corrupt);
    expect(() => store.list(actor("alice"))).toThrow(corrupt);
    expect(() => store.read(actor("alice"), first.conversation_id)).toThrow(
      corrupt,
    );
  });

  it("reports a shapeless stored body as CONVERSATION_CORRUPT, not TypeError", () => {
    const { sql, store } = makeStore();
    const opened = openThread(store, "alice", "bob", "open-1", "hello");
    sql.db
      .prepare("UPDATE agent_conversations SET body='{}' WHERE id=?")
      .run(opened.conversation_id);
    expect(() => store.read(actor("alice"), opened.conversation_id)).toThrow(
      corrupt,
    );
    expect(() => store.list(actor("alice"))).toThrow(corrupt);
  });

  it("refuses array-shaped opened_by/target/draft in a stored body", () => {
    for (const field of ["opened_by", "target", "draft"] as const) {
      const { sql, store } = makeStore();
      const opened = openThread(store, "alice", "bob", "open-1", "hello");
      const row = sql.db
        .prepare("SELECT body FROM agent_conversations WHERE id=?")
        .get(opened.conversation_id) as { body: string };
      const body = JSON.parse(row.body) as Record<string, unknown>;
      body[field] = [];
      sql.db
        .prepare("UPDATE agent_conversations SET body=? WHERE id=?")
        .run(JSON.stringify(body), opened.conversation_id);
      expect(() => store.read(actor("alice"), opened.conversation_id)).toThrow(
        corrupt,
      );
    }
  });

  it("refuses non-string opened_by identity in a stored body", () => {
    const { sql, store } = makeStore();
    const opened = openThread(store, "alice", "bob", "open-1", "hello");
    const row = sql.db
      .prepare("SELECT body FROM agent_conversations WHERE id=?")
      .get(opened.conversation_id) as { body: string };
    const body = JSON.parse(row.body) as Record<string, unknown>;
    body.opened_by = { installation_id: 42, bot_name: "alice" };
    sql.db
      .prepare("UPDATE agent_conversations SET body=? WHERE id=?")
      .run(JSON.stringify(body), opened.conversation_id);
    expect(() => store.read(actor("alice"), opened.conversation_id)).toThrow(
      corrupt,
    );
  });
});
