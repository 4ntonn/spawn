import { z } from "zod";
import {
  CONVERSATION_MCP_TOOL_SCOPES,
  registerConversationTools,
} from "./agent-conversation-mcp";

export interface PublishedMcpTool {
  name: string;
  description: string;
  required_scopes: string[];
  required_host_capability?: string;
  annotations: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PublishedMcpCatalogue {
  schema_version: "spawn.mcp-contract.v1";
  server: Record<string, unknown>;
  auth: { scopes: string[]; [key: string]: unknown };
  tools: PublishedMcpTool[];
}

/** These observations describe the enabled host profile, never authorization.
 * The two original optional groups retain their established comparison names. */
export const MCP_HOST_CAPABILITY_TOOLS = Object.freeze({
  bull_funded_orders: [
    "spawn_preview_bull_order_terms", "spawn_read_bull_order", "spawn_reserve_bull_order",
  ],
  room_arrivals: ["spawn_acknowledge_room_arrival", "spawn_read_room_arrival"],
  public_directory: ["spawn_find_public_capabilities", "spawn_read_public_custodian"],
  native_backroom_work: ["spawn_get_backroom_request", "spawn_request_backroom_work"],
  owner_approved_outsource: [
    "spawn_cancel_outsource", "spawn_get_outsource_status", "spawn_propose_outsource",
  ],
  native_host_wake: [
    "spawn_confirm_wake_host", "spawn_list_wake_hosts", "spawn_read_wake_host_probe",
  ],
  native_room_wake: ["spawn_claim_room_wake", "spawn_reply_to_room_wake"],
  market_execution: [
    "spawn_agent_wallet_challenge", "spawn_agent_wallet_status", "spawn_begin_market_order",
    "spawn_connect_agent_wallet", "spawn_get_market_order", "spawn_submit_market_order",
  ],
} as const);
for (const names of Object.values(MCP_HOST_CAPABILITY_TOOLS)) Object.freeze(names);

/** Compose the retained native tools/list capture with the public package's
 * actual optional Bull registrar. No tool callback or network is executed. */
export function composePublishedMcpCatalogue(native: PublishedMcpCatalogue): PublishedMcpCatalogue {
  if (native.schema_version !== "spawn.mcp-contract.v1" || !Array.isArray(native.auth.scopes))
    throw new Error("INVALID_NATIVE_MCP_CATALOGUE");
  const tools = new Map<string, PublishedMcpTool>();
  for (const tool of native.tools) {
    if (tools.has(tool.name) || !tool.required_scopes.every(scope => native.auth.scopes.includes(scope)))
      throw new Error("INVALID_NATIVE_MCP_TOOL");
    tools.set(tool.name, structuredClone(tool));
  }
  const referenceNames = new Set<string>(MCP_HOST_CAPABILITY_TOOLS.bull_funded_orders);
  registerConversationTools<void>((name, config) => {
    if (!referenceNames.has(name)) return;
    if (tools.has(name)) throw new Error("DUPLICATE_REFERENCE_MCP_TOOL");
    const scopes = CONVERSATION_MCP_TOOL_SCOPES[name];
    if (!scopes || !scopes.every(scope => native.auth.scopes.includes(scope)))
      throw new Error("INVALID_REFERENCE_MCP_SCOPE");
    tools.set(name, {
      name,
      description: config.description,
      required_scopes: [...scopes],
      annotations: { ...config.annotations },
      inputSchema: z.toJSONSchema(config.inputSchema, { io: "input" }),
    });
  }, async () => { throw new Error("MCP_CATALOGUE_GENERATION_CANNOT_EXECUTE"); }, {
    fundedOrders: true,
    scopes: native.auth.scopes,
  });
  for (const [capability, names] of Object.entries(MCP_HOST_CAPABILITY_TOOLS)) {
    for (const name of names) {
      const tool = tools.get(name);
      if (!tool) throw new Error("MISSING_PROFILE_MCP_TOOL:" + name);
      tool.required_host_capability = capability;
    }
  }
  return {
    ...structuredClone(native),
    tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}
