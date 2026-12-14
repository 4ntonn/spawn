import { z } from "zod";
import { CONVERSATION_MCP_TOOL_SCOPES, registerConversationTools } from "./agent-conversation-mcp";
import { MCP_HOST_CAPABILITY_TOOLS, type PublishedMcpTool } from "./mcp-catalogue-export";

/** A component contract for the public conversation registrar. It is not a
 * complete endpoint catalogue, host observation or installation grant. */
export interface ReferenceConversationMcpProfile {
  schema_version: "spawn.mcp-reference-profile.v1";
  profile_id: "public-conversation.v1";
  component: "registerConversationTools";
  host_options: { fundedOrders: true };
  scopes: string[];
  tools: PublishedMcpTool[];
}

/** Capture actual public registrar definitions. Callback execution is forbidden;
 * schema generation never mounts a host, reads credentials or starts work. */
export function referenceConversationMcpProfile(): ReferenceConversationMcpProfile {
  const scopes = [...new Set(Object.values(CONVERSATION_MCP_TOOL_SCOPES).flat())].sort();
  const funded = new Set<string>(MCP_HOST_CAPABILITY_TOOLS.bull_funded_orders);
  const tools = new Map<string, PublishedMcpTool>();
  registerConversationTools<void>((name, config) => {
    const required = CONVERSATION_MCP_TOOL_SCOPES[name];
    if (tools.has(name) || !required || !required.every(scope => scopes.includes(scope)))
      throw new Error("INVALID_REFERENCE_CONVERSATION_TOOL");
    tools.set(name, {
      name,
      description: config.description,
      required_scopes: [...required],
      ...(funded.has(name) ? { required_host_capability: "bull_funded_orders" } : {}),
      annotations: { ...config.annotations },
      inputSchema: z.toJSONSchema(config.inputSchema, { io: "input" }),
    });
  }, async () => { throw new Error("MCP_PROFILE_GENERATION_CANNOT_EXECUTE"); }, {
    fundedOrders: true,
    scopes,
  });
  return {
    schema_version: "spawn.mcp-reference-profile.v1",
    profile_id: "public-conversation.v1",
    component: "registerConversationTools",
    host_options: { fundedOrders: true },
    scopes,
    tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}
