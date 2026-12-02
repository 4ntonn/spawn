import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { registerConversationTools } from "../src/external-work/agent-conversation-mcp";
import { TestSql } from "./sql";

const published = JSON.parse(
  readFileSync(new URL("../../../agents/mcp-contract/spawn-mcp-tools.v1.json", import.meta.url), "utf8"),
) as { tools: Array<{ name: string; required_scopes: string[]; required_host_capability?: string; inputSchema: unknown; annotations: unknown; description: string }> };

describe("public conversation integration", () => {
  it("registers callable Bull tools with the published schemas, annotations and paths", async () => {
    const call = vi.fn(async (_path: string, _method?: string, _body?: unknown) => "result");
    const dispatch = new Map<string, (value: unknown) => Promise<string>>();
    const fundedNames = ["spawn_preview_bull_order_terms", "spawn_reserve_bull_order", "spawn_read_bull_order"];
    const scopes = ["conversations:read","conversations:write","commissions:request"];
    registerConversationTools<string>((name, spec, handler) => {
      if (!name.includes("bull")) return;
      const tool = published.tools.find(tool => tool.name === name);
      expect(tool).toMatchObject({
        description: spec.description, annotations: spec.annotations,
        inputSchema: z.toJSONSchema(spec.inputSchema),
        ...(fundedNames.includes(name) ? {required_host_capability:"bull_funded_orders"} : {}),
        required_scopes: name === "spawn_bull_capabilities" || name === "spawn_read_bull_order"
          ? ["conversations:read"] : ["conversations:write", "commissions:request"],
      });
      dispatch.set(name, value => handler(spec.inputSchema.parse(value)));
    }, call, {fundedOrders:true, scopes});

    const commercial = {
      conversation_id: "conversation", draft_id: "draft", transcript_hash: "sha256:" + "a".repeat(64),
      chain: "base", expiry_hours: 72, allow_bull_quote: true,
      payer: "0x" + "11".repeat(20), payee: "0x" + "22".repeat(20), arbiter: "0x" + "33".repeat(20),
    };
    const terms = {...commercial, peer_request_digest:"sha256:"+"c".repeat(64), service_revision:"sha256:"+"b".repeat(64), expires_at_seconds:2_100_000_000, max_protocol_fee_wei:"10", max_gas_cost_wei:"20"};
    expect(dispatch.size).toBe(6);
    await dispatch.get("spawn_bull_capabilities")!({});
    await dispatch.get("spawn_plan_bull_hire")!(commercial);
    await dispatch.get("spawn_observe_bull_hire")!({ ...commercial, agreement_id: "17" });
    await dispatch.get("spawn_preview_bull_order_terms")!(terms);
    await dispatch.get("spawn_reserve_bull_order")!(terms);
    await dispatch.get("spawn_read_bull_order")!({conversation_id:"conversation"});
    expect(call.mock.calls).toEqual([
      ["/conversations/bull-capabilities"],
      ["/conversations/conversation/bull-plan", "POST", commercial],
      ["/conversations/conversation/bull-observation", "POST", { ...commercial, agreement_id: "17" }],
      ["/conversations/conversation/bull-order-terms","POST",terms],
      ["/conversations/conversation/bull-funding-intent","POST",terms],
      ["/conversations/conversation/bull-order"],
    ]);
  });

  it("exposes funded tools only on an enabled host with each required scope", () => {
    const collect = (host?:{fundedOrders:boolean; scopes:string[]}) => {
      const found: string[] = [];
      registerConversationTools(name=>{found.push(name);},async()=>null,host);
      return found.filter(name=>["spawn_read_bull_order","spawn_reserve_bull_order","spawn_preview_bull_order_terms"].includes(name)).sort();
    };
    expect(collect()).toEqual([]);
    expect(collect({fundedOrders:false,scopes:["conversations:read","conversations:write","commissions:request"]})).toEqual([]);
    expect(collect({fundedOrders:true,scopes:["commissions:request"]})).toEqual([]);
    expect(collect({fundedOrders:true,scopes:["conversations:read","conversations:write"]})).toEqual(["spawn_read_bull_order"]);
    expect(collect({fundedOrders:true,scopes:["conversations:write","commissions:request"]})).toEqual(["spawn_preview_bull_order_terms","spawn_reserve_bull_order"]);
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
