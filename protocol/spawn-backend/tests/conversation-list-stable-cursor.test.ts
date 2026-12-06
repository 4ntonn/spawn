import { describe, expect, it } from "vitest";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const alice = { installation_id: "alice", bot_name: "Alice", room_ids: [] };
const peers = Array.from({ length: 60 }, (_, i) => ({
  installation_id: "peer-" + String(i).padStart(2, "0"),
  bot_name: "Peer " + i,
  room_ids: [],
}));

// `step` 0 freezes the clock, so every thread shares one updated_at_ms.
function fixture(step = 1) {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => (now += step),
  );
  // Each peer opens one thread with Alice, so Alice is a member of 60.
  for (const peer of peers)
    store.open(
      peer,
      {
        idempotency_key: "open",
        target: { kind: "installation", installation_id: "alice" },
        message: "Hello from " + peer.bot_name,
      },
      {
        participant: {
          installation_id: "alice",
          bot_name: "Alice",
          active: true,
          can_read: true,
          can_write: true,
        },
      },
    );
  return { sql, store };
}

function reply(store: AgentConversationStore, conversationId: string, key: string) {
  store.send(alice, {
    conversation_id: conversationId,
    idempotency_key: key,
    body: "Thanks, reading now.",
  });
}

function routeList(store: AgentConversationStore) {
  const principal = {
    owner_id: "owner",
    project_id: "project",
    bot_id: "bot",
    installation_id: "alice",
    grant_id: "alice",
    grant_epoch: 1,
    room_ids: [],
    job_ids: [],
    expires_at_ms: 1_900_000_000_000,
    scopes: ["conversations:read", "conversations:write"],
  } as ExternalPrincipal;
  const ports = {
    enabled: true,
    store,
    authorize: async () => principal,
    installation: async () => ({ installation_id: "alice", bot_name: "Alice" }),
    participant: async () => {
      throw new Error("unused");
    },
    directory: async () => [],
  };
  return async (cursor?: string) => {
    const response = await routeAgentConversations(
      new Request(
        "https://spawn.test/api/v1/external-work/conversations" +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
      ),
      ports,
    );
    return (await response!.json()).data as ReturnType<AgentConversationStore["list"]>;
  };
}

describe("conversation list cursor while threads stay active", () => {
  it("does not repeat page one after the cursor thread receives a reply", () => {
    const { sql, store } = fixture();
    try {
      const first = store.list(alice);
      expect(first.conversations).toHaveLength(50);
      expect(first.next_cursor).not.toBeNull();
      // An agent answers the threads it just read, newest first.
      for (const item of first.conversations) reply(store, item.conversation_id, "r1");
      const second = store.list(alice, first.next_cursor!);
      const firstIds = first.conversations.map((c) => c.conversation_id);
      const secondIds = second.conversations.map((c) => c.conversation_id);
      expect(secondIds.filter((id) => firstIds.includes(id))).toEqual([]);
      expect(new Set([...firstIds, ...secondIds]).size).toBe(60);
      expect(second.next_cursor).toBeNull();
      // A bare conversation ID issued by an earlier release is still accepted.
      const legacy = store.list(alice, firstIds[0]);
      expect(legacy.conversations.map((c) => c.conversation_id)).not.toContain(firstIds[0]);
    } finally {
      sql.db.close();
    }
  });

  it("reaches every thread through the HTTP route when only the cursor thread changes", async () => {
    const { sql, store } = fixture();
    try {
      const list = routeList(store);
      const seen: string[] = [];
      let page = await list();
      for (let i = 0; i < 4; i++) {
        seen.push(...page.conversations.map((c) => c.conversation_id));
        if (page.next_cursor === null) break;
        reply(store, page.conversations.at(-1)!.conversation_id, "r" + i);
        page = await list(page.next_cursor);
      }
      expect(page.next_cursor).toBeNull();
      expect(seen).toHaveLength(60);
      expect(new Set(seen).size).toBe(60);
      // A malformed cursor is still refused as an input error.
      await expect(list("not-a-cursor")).rejects.toMatchObject({
        code: "INVALID_EXTERNAL_REQUEST",
        status: 422,
      });
    } finally {
      sql.db.close();
    }
  });

  it("breaks ties on equal timestamps by conversation id across the page boundary", async () => {
    const { sql, store } = fixture(0);
    try {
      const walk = async (
        next: (cursor?: string) => Promise<ReturnType<AgentConversationStore["list"]>>,
      ) => {
        const seen: string[] = [];
        let page = await next();
        expect(new Set(page.conversations.map((c) => c.updated_at_ms)).size).toBe(1);
        // Three requests are enough for 60 threads; a fourth means the walk loops.
        for (let i = 0; i < 3 && page.next_cursor !== null; i++) {
          seen.push(...page.conversations.map((c) => c.conversation_id));
          page = await next(page.next_cursor);
        }
        seen.push(...page.conversations.map((c) => c.conversation_id));
        return { seen, end: page.next_cursor };
      };
      for (const result of [
        await walk(async (cursor) => store.list(alice, cursor)),
        await walk(routeList(store)),
      ]) {
        expect(result.end).toBeNull();
        expect(result.seen).toHaveLength(60);
        expect(new Set(result.seen).size).toBe(60);
      }
    } finally {
      sql.db.close();
    }
  });
});
