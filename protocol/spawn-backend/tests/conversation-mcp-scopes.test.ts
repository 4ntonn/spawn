import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { registerConversationTools } from "../src/external-work/agent-conversation-mcp";

const published = JSON.parse(
  readFileSync(
    new URL(
      "../../../agents/mcp-contract/spawn-mcp-tools.v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  tools: Array<{
    name: string;
    required_scopes: string[];
    required_host_capability?: string;
  }>;
};

const SCOPES = [
  "conversations:read",
  "conversations:write",
  "commissions:request",
] as const;

function listed(host?: { fundedOrders: boolean; scopes: readonly string[] }) {
  const names: string[] = [];
  registerConversationTools(
    (name) => {
      names.push(name);
    },
    async () => null,
    host,
  );
  return names.sort();
}

// Every tool this registrar can serve, as the generated contract describes it.
const served = listed({ fundedOrders: true, scopes: SCOPES });
const contract = new Map(published.tools.map((tool) => [tool.name, tool]));

describe("conversation MCP registrar lists only tools the installation's scopes allow", () => {
  it("serves only tools that are in the generated contract", () => {
    expect(served.length).toBe(13);
    for (const name of served) expect(contract.has(name), name).toBe(true);
  });

  const subsets = Array.from({ length: 2 ** SCOPES.length }, (_, mask) =>
    SCOPES.filter((_, bit) => mask & (1 << bit)),
  );
  const cases = subsets.flatMap((scopes) =>
    [false, true].map((fundedOrders) => ({
      fundedOrders,
      scopes,
      label: scopes.join(" + ") || "no scope",
    })),
  );

  it.each(cases)(
    "$label, fundedOrders $fundedOrders",
    ({ fundedOrders, scopes }) => {
      const expected = served
        .filter((name) => {
          const tool = contract.get(name)!;
          return (
            tool.required_scopes.every((scope) =>
              scopes.includes(scope as never),
            ) &&
            (tool.required_host_capability === undefined || fundedOrders)
          );
        })
        .sort();
      expect(listed({ fundedOrders, scopes })).toEqual(expected);
    },
  );

  it("keeps the unscoped registrar's baseline list for hosts that filter themselves", () => {
    expect(listed()).toEqual(
      served.filter(
        (name) => contract.get(name)!.required_host_capability === undefined,
      ),
    );
  });
});
