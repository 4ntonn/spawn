import { describe, expect, it } from "vitest";
import { MCP_HOST_CAPABILITY_TOOLS } from "../src/external-work/mcp-catalogue-export";

describe("MCP host capability tool table", () => {
  it("cannot be widened or rewritten through its export", () => {
    expect(Object.isFrozen(MCP_HOST_CAPABILITY_TOOLS)).toBe(true);
    for (const names of Object.values(MCP_HOST_CAPABILITY_TOOLS)) {
      expect(Object.isFrozen(names)).toBe(true);
    }
    expect(() =>
      (MCP_HOST_CAPABILITY_TOOLS.bull_funded_orders as unknown as string[]).push(
        "spawn_injected_tool",
      ),
    ).toThrow();
    expect(MCP_HOST_CAPABILITY_TOOLS.bull_funded_orders).toContain(
      "spawn_read_bull_order",
    );
  });
});
