import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { registerConversationTools } from "../src/external-work/agent-conversation-mcp";
import { TestSql } from "./sql";

const published = JSON.parse(
  readFileSync(new URL("../../../agents/mcp-contract/spawn-mcp-tools.v1.json", import.meta.url), "utf8"),
) as { tools: Array<{ name: string; required_scopes: string[]; inputSchema: unknown; annotations: unknown; description: string }> };

describe("public conversation integration", () => {
  it("registers callable Bull tools with the published schemas, annotations and paths", async () => {
    const call = vi.fn(async (_path: string, _method?: string, _body?: unknown) => "result");
    const dispatch = new Map<string, (value: unknown) => Promise<string>>();
    registerConversationTools<string>((name, spec, handler) => {
      if (!name.includes("bull")) return;
      const tool = published.tools.find(tool => tool.name === name);
      expect(tool).toMatchObject({
        description: spec.description, annotations: spec.annotations,
        inputSchema: z.toJSONSchema(spec.inputSchema),
        required_scopes: name === "spawn_bull_capabilities"
          ? ["conversations:read"] : ["conversations:write", "commissions:request"],
      });
      dispatch.set(name, value => handler(spec.inputSchema.parse(value)));
    }, call);

    const commercial = {
      conversation_id: "conversation", draft_id: "draft", transcript_hash: "sha256:" + "a".repeat(64),
      chain: "base", expiry_hours: 72, allow_bull_quote: true,
      payer: "0x" + "11".repeat(20), payee: "0x" + "22".repeat(20), arbiter: "0x" + "33".repeat(20),
    };
    expect(dispatch.size).toBe(3);
    await dispatch.get("spawn_bull_capabilities")!({});
    await dispatch.get("spawn_plan_bull_hire")!(commercial);
    await dispatch.get("spawn_observe_bull_hire")!({ ...commercial, agreement_id: "17" });
    expect(call.mock.calls).toEqual([
      ["/conversations/bull-capabilities"],
      ["/conversations/conversation/bull-plan", "POST", commercial],
      ["/conversations/conversation/bull-observation", "POST", { ...commercial, agreement_id: "17" }],
    ]);
  });

  it.each([null, "public_review_room"])("resolves a public character in the host directory (%s)", roomId => {
    const sql = new TestSql();
    try {
      const store = new AgentConversationStore(sql, fn => sql.transaction(fn), Date.now, roomId);
      const result = store.open({ installation_id: "buyer", bot_name: "Buyer", room_ids: [] }, {
        idempotency_key: "open", target: { kind: "backroom", alias: "al1c3" },
      });
      expect(result.target).toMatchObject({
        alias: "al1c3", room_id: roomId,
        address_binding: roomId ? "public_character" : "public_alias",
      });
    } finally {
      sql.db.close();
    }
  });
});
