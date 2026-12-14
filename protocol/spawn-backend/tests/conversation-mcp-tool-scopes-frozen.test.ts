import { describe, expect, it } from "vitest";
import { CONVERSATION_MCP_TOOL_SCOPES } from "../src/external-work/agent-conversation-mcp";

describe("conversation MCP tool scopes", () => {
  it("cannot be cleared or rewritten through their export", () => {
    expect(Object.isFrozen(CONVERSATION_MCP_TOOL_SCOPES)).toBe(true);
    for (const scopes of Object.values(CONVERSATION_MCP_TOOL_SCOPES)) {
      expect(Object.isFrozen(scopes)).toBe(true);
    }
    expect(() =>
      (CONVERSATION_MCP_TOOL_SCOPES.spawn_send_message as string[]).length = 0,
    ).toThrow();
    expect(() =>
      (CONVERSATION_MCP_TOOL_SCOPES as Record<string, readonly string[]>).spawn_send_message = [],
    ).toThrow();
    expect(CONVERSATION_MCP_TOOL_SCOPES.spawn_send_message).toEqual([
      "conversations:write",
    ]);
    expect(CONVERSATION_MCP_TOOL_SCOPES.spawn_reserve_bull_order).toEqual([
      "conversations:write",
      "commissions:request",
    ]);
    expect(Object.keys(CONVERSATION_MCP_TOOL_SCOPES)).toHaveLength(13);
  });
});
