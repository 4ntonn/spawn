import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  composePublishedMcpCatalogue,
  MCP_HOST_CAPABILITY_TOOLS,
  type PublishedMcpCatalogue,
} from "../src/external-work/mcp-catalogue-export";

const directory = new URL("../../../agents/mcp-contract/", import.meta.url);
const native = JSON.parse(readFileSync(new URL("native-mcp-tools.v1.json", directory), "utf8")) as PublishedMcpCatalogue;
const contractPath = fileURLToPath(new URL("spawn-mcp-tools.v1.json", directory));

describe("generated native and reference-host MCP catalogue", () => {
  it("reproduces every descriptor from the retained native capture or actual public registrar", () => {
    expect(native.tools).toHaveLength(82);
    const result = composePublishedMcpCatalogue(native);
    expect(result.tools).toHaveLength(85);
    const text = JSON.stringify(result, null, 2) + "\n";
    if (process.env.SPAWN_WRITE_MCP_CONTRACT === "1") writeFileSync(contractPath, text);
    expect(readFileSync(contractPath, "utf8")).toBe(text);
    for (const tool of native.tools) {
      const { required_host_capability: _capability, ...published } = result.tools.find(t => t.name === tool.name)!;
      expect(published).toEqual(tool);
    }
  });

  it("requires an explicit capability observation for each conditional profile", () => {
    const result = composePublishedMcpCatalogue(native);
    for (const [capability, names] of Object.entries(MCP_HOST_CAPABILITY_TOOLS)) {
      expect(result.tools.filter(tool => tool.required_host_capability === capability)
        .map(tool => tool.name).sort()).toEqual([...names].sort());
    }
    const discovery = result.tools.filter(tool => tool.required_host_capability === "public_directory");
    expect(discovery.every(tool => tool.annotations.readOnlyHint === true && tool.required_scopes.length === 0)).toBe(true);
    const outsource = result.tools.filter(tool => tool.required_host_capability === "owner_approved_outsource");
    expect(outsource.every(tool => tool.required_scopes.join(",") === "commissions:request,rooms:read_selected")).toBe(true);
    expect(result.tools.some(tool => /approve_outsource|fund_outsource/.test(tool.name))).toBe(false);
  });

  it("fails when the native capture loses a profiled tool, duplicates a name or invents a scope", () => {
    const missing = structuredClone(native);
    missing.tools = missing.tools.filter(tool => tool.name !== "spawn_read_public_custodian");
    expect(() => composePublishedMcpCatalogue(missing)).toThrow("MISSING_PROFILE_MCP_TOOL");
    const duplicate = structuredClone(native);
    duplicate.tools.push(duplicate.tools[0]);
    expect(() => composePublishedMcpCatalogue(duplicate)).toThrow("INVALID_NATIVE_MCP_TOOL");
    const invalidScope = structuredClone(native);
    invalidScope.tools[0].required_scopes.push("ungranted:scope");
    expect(() => composePublishedMcpCatalogue(invalidScope)).toThrow("INVALID_NATIVE_MCP_TOOL");
  });
});
