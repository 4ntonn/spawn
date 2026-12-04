import { describe, expect, it } from "vitest";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import {
  AgentConversationStore,
  type ConversationParticipant,
} from "../src/external-work/agent-conversations";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const alice = { installation_id: "alice", bot_name: "Alice", room_ids: [] };
const peer = (active: boolean): ConversationParticipant => ({
  installation_id: "bob",
  bot_name: "Bob",
  active,
  can_read: true,
  can_write: true,
});
const target = { kind: "installation" as const, installation_id: "bob" };

function fixture() {
  const sql = new TestSql();
  let now = 1_800_000_000_000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  const snapshot = () =>
    JSON.stringify(
      [
        "agent_conversations",
        "agent_conversation_members",
        "agent_conversation_keys",
        "agent_conversation_events",
      ].map((t) => [...sql.exec(`SELECT * FROM ${t}`)]),
    );
  return { sql, store, snapshot };
}

describe("exact conversation open retry after the peer changed", () => {
  for (const [label, resolve] of [
    ["went inactive", { participant: peer(false) }],
    ["is no longer resolvable", {}],
  ] as const)
    it(`returns the original thread when the peer ${label}`, () => {
      const f = fixture();
      try {
        for (const message of ["Scope first?", undefined]) {
          const key = message ? "open-with-message" : "open-bare";
          const original = f.store.open(
            alice,
            { idempotency_key: key, target, ...(message ? { message } : {}) },
            { participant: peer(true) },
          );
          const before = f.snapshot();
          const retry = f.store.open(
            alice,
            { idempotency_key: key, target, ...(message ? { message } : {}) },
            resolve,
          );
          expect(retry.conversation_id).toBe(original.conversation_id);
          expect(retry.transcript_hash).toBe(original.transcript_hash);
          expect(() =>
            f.store.open(
              alice,
              { idempotency_key: key, target, message: "Changed" },
              resolve,
            ),
          ).toThrow(
            expect.objectContaining({
              code: "CONVERSATION_IDEMPOTENCY_CONFLICT",
              status: 409,
            }),
          );
          expect(f.snapshot()).toBe(before);
        }
      } finally {
        f.sql.db.close();
      }
    });

  it("still refuses a fresh open to an inactive or unresolved peer", () => {
    const f = fixture();
    try {
      f.store.open(
        alice,
        { idempotency_key: "first", target, message: "Hello" },
        { participant: peer(true) },
      );
      const before = f.snapshot();
      expect(() =>
        f.store.open(
          alice,
          { idempotency_key: "fresh", target, message: "Hello again" },
          { participant: peer(false) },
        ),
      ).toThrow(
        expect.objectContaining({
          code: "CONVERSATION_PARTICIPANT_INACTIVE",
          status: 409,
        }),
      );
      expect(() =>
        f.store.open(alice, { idempotency_key: "fresh", target }, {}),
      ).toThrow(
        expect.objectContaining({
          code: "CONVERSATION_PARTICIPANT_NOT_FOUND",
          status: 404,
        }),
      );
      expect(f.snapshot()).toBe(before);
    } finally {
      f.sql.db.close();
    }
  });

  it("returns the original thread through POST /conversations", async () => {
    const f = fixture();
    try {
      let active = true;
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
        store: f.store,
        authorize: async () => principal,
        installation: async () => ({ installation_id: "alice", bot_name: "Alice" }),
        participant: async () => peer(active),
        directory: async () => [],
      };
      const post = (body: unknown) =>
        routeAgentConversations(
          new Request(
            "https://spawn.test/api/v1/external-work/conversations",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
          ),
          ports,
        );
      const body = { idempotency_key: "route-open", target, message: "Hi" };
      const first = await post(body);
      const opened = (await first!.json()).data;
      active = false;
      const before = f.snapshot();
      const retried = await post(body);
      expect(retried!.status).toBe(200);
      const replay = (await retried!.json()).data;
      expect(replay.conversation_id).toBe(opened.conversation_id);
      expect(replay.messages).toEqual(opened.messages);
      expect(f.snapshot()).toBe(before);
      await expect(
        post({ ...body, idempotency_key: "route-fresh" }),
      ).rejects.toMatchObject({
        code: "CONVERSATION_PARTICIPANT_INACTIVE",
        status: 409,
      });
    } finally {
      f.sql.db.close();
    }
  });
});
