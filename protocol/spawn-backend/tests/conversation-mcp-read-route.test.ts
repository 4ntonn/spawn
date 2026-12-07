import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { registerConversationTools } from "../src/external-work/agent-conversation-mcp";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

// spawn_read_conversation is annotated openWorldHint: false and reads one
// conversation. The router answers GET /conversations/targets with the target
// list and GET /conversations/bull-capabilities with a fetch to the Bull
// provider, so those names must not reach it as a conversation id.
// spawn_read_bull_order appends /bull-order, so "bull-services" must not
// reach it either: GET /conversations/bull-services/bull-order matches the
// Bull services discovery route and returns an offers listing (200) instead
// of the 404 a missing order deserves. The same holds for
// "bull-service-hires": GET /conversations/bull-service-hires/bull-order is
// caught by the same bull-(?:services|service-hires) prefix and lands in the
// hire-read branch instead of the order route's 404.
const principal = {
  owner_id: "owner", project_id: "project", bot_id: "bot", installation_id: "sender",
  grant_id: "sender", grant_epoch: 1, room_ids: [], job_ids: [], expires_at_ms: 1900000000000,
  scopes: ["conversations:read", "conversations:write"],
} as ExternalPrincipal;
const reserved = ["targets", "bull-capabilities", "bull-services", "bull-service-hires"];

function host() {
  const sql = new TestSql();
  let now = 1800000000000;
  const store = new AgentConversationStore(sql, (fn) => sql.transaction(fn), () => ++now);
  const ports = {
    enabled: true, store, directory: async () => [],
    authorize: async () => principal,
    installation: async () => ({ installation_id: "sender", bot_name: "Sender" }),
    participant: async (installation_id: string) => ({
      installation_id, bot_name: "Peer", active: true, can_read: true, can_write: true,
    }),
  };
  const call = async (path: string) => {
    const response = await routeAgentConversations(
      new Request("https://spawn.test/api/v1/external-work" + path), ports as never);
    return response!.json() as Promise<{ data?: unknown; error?: unknown }>;
  };
  const tools = new Map<string, { schema: z.ZodType; run: (input: never) => Promise<unknown> }>();
  registerConversationTools((name, spec, handler) => {
    tools.set(name, { schema: spec.inputSchema, run: handler as never });
  }, call, { fundedOrders: true, scopes: ["conversations:read", "conversations:write", "commissions:request"] });
  const read = tools.get("spawn_read_conversation")!;
  const readBullOrder = tools.get("spawn_read_bull_order")!;
  return {
    sql, store,
    read: async (input: unknown) => read.run(read.schema.parse(input) as never),
    readBullOrder: async (input: unknown) => readBullOrder.run(readBullOrder.schema.parse(input) as never),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("spawn_read_conversation route", () => {
  it.each(reserved)("refuses %s as a conversation id and makes no request", async (name) => {
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const h = host();
    try {
      await expect(h.read({ conversation_id: name })).rejects.toBeInstanceOf(z.ZodError);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      h.sql.db.close();
    }
  });

  it("still reads a conversation, and an unknown id is still the store's refusal", async () => {
    const h = host();
    try {
      const opened = h.store.open(
        { installation_id: "sender", bot_name: "Sender", room_ids: [] },
        { idempotency_key: "open", target: { kind: "backroom", alias: "al1c3" } },
      );
      const read = (await h.read({ conversation_id: opened.conversation_id })) as { data: { conversation_id: string } };
      expect(read.data.conversation_id).toBe(opened.conversation_id);
      await expect(h.read({ conversation_id: "agent_conversation_missing" })).rejects.toThrow("NOT_FOUND");
    } finally {
      h.sql.db.close();
    }
  });
});

describe("spawn_read_bull_order route", () => {
  it("refuses bull-services as a conversation id and makes no request", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const h = host();
    try {
      await expect(h.readBullOrder({ conversation_id: "bull-services" })).rejects.toBeInstanceOf(z.ZodError);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      h.sql.db.close();
    }
  });

  it("refuses bull-service-hires as a conversation id and makes no request", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const h = host();
    try {
      await expect(h.readBullOrder({ conversation_id: "bull-service-hires" })).rejects.toBeInstanceOf(z.ZodError);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      h.sql.db.close();
    }
  });

  it("an unknown id is still the order route's refusal, not a discovery listing", async () => {
    const h = host();
    try {
      await expect(h.readBullOrder({ conversation_id: "agent_conversation_missing" })).rejects.toThrow("NOT_FOUND");
    } finally {
      h.sql.db.close();
    }
  });
});
