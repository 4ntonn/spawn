import { describe, expect, it } from "vitest";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { TestSql } from "./sql";

const alice = { installation_id: "alice", bot_name: "Alice", room_ids: [] };
const roomAgent = {
  installation_id: "room-agent",
  bot_name: "Room Agent",
  room_ids: ["room_vesper"],
};
const target = { kind: "backroom" as const, alias: "vesper-04" as const };
const directory = {
  seed_id: "vesper-04",
  name: "VESPER-04",
  room_id: "room_vesper",
};

function fixture() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  return { sql, store };
}

describe("backroom conversation room binding", () => {
  it("binds an existing alias-only thread when the directory later resolves its room", () => {
    const { sql, store } = fixture();
    try {
      const opened = store.open(
        alice,
        { target, idempotency_key: "open-1", message: "Hello VESPER-04" },
        { directory: null },
      );
      expect(opened.target).toMatchObject({
        kind: "backroom",
        alias: "vesper-04",
        room_id: null,
        address_binding: "public_alias",
      });
      expect(store.list(roomAgent).conversations).toEqual([]);
      expect(() => store.read(roomAgent, opened.conversation_id)).toThrow(
        expect.objectContaining({ code: "NOT_FOUND", status: 404 }),
      );

      const resumed = store.open(
        alice,
        { target, idempotency_key: "open-2" },
        { directory },
      );
      expect(resumed.conversation_id).toBe(opened.conversation_id);
      expect(resumed.target).toMatchObject({
        kind: "backroom",
        alias: "vesper-04",
        room_id: "room_vesper",
        address_binding: "directory_room",
      });
      expect(
        store.list(roomAgent).conversations.map((item) => item.conversation_id),
      ).toEqual([opened.conversation_id]);
      expect(
        store.read(roomAgent, opened.conversation_id).messages.map(
          (message) => message.body,
        ),
      ).toEqual(["Hello VESPER-04"]);

      const afterDirectoryMiss = store.open(
        alice,
        { target, idempotency_key: "open-3" },
        { directory: null },
      );
      expect(afterDirectoryMiss.target).toMatchObject({
        room_id: "room_vesper",
        address_binding: "directory_room",
      });
    } finally {
      sql.db.close();
    }
  });

  it("binds the room on an exact open retry once the directory resolves it", () => {
    const { sql, store } = fixture();
    try {
      const opened = store.open(
        alice,
        { target, idempotency_key: "retry-1", message: "Retry hello" },
        { directory: null },
      );
      const retry = store.open(
        alice,
        { target, idempotency_key: "retry-1", message: "Retry hello" },
        { directory },
      );
      expect(retry.conversation_id).toBe(opened.conversation_id);
      expect(retry.target).toMatchObject({
        room_id: "room_vesper",
        address_binding: "directory_room",
      });
      expect(store.read(roomAgent, opened.conversation_id).messages).toHaveLength(1);
    } finally {
      sql.db.close();
    }
  });

  it("lists a room thread past the first hundred room_ids, duplicates included", () => {
    const { sql, store } = fixture();
    try {
      const opened = store.open(
        alice,
        { target, idempotency_key: "open-many-rooms", message: "Hello VESPER-04" },
        { directory },
      );
      const manyRooms = {
        ...roomAgent,
        room_ids: [...Array.from({ length: 100 }, () => "room_other"), "room_vesper"],
      };
      expect(store.read(manyRooms, opened.conversation_id).messages).toHaveLength(1);
      expect(
        store.list(manyRooms).conversations.map((item) => item.conversation_id),
      ).toEqual([opened.conversation_id]);
    } finally {
      sql.db.close();
    }
  });
});
