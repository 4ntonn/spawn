import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversationContract, CONVERSATION_CONTRACT_SHA256 } from "../src/core/conversation-tools.mjs";
import { conversationOpenSchema } from "../src/external-work/agent-conversations";
import { referenceConversationMcpProfile } from "../src/external-work/conversation-mcp-profile";
import type { PublishedMcpCatalogue, PublishedMcpTool } from "../src/external-work/mcp-catalogue-export";

const directory = new URL("../../../agents/mcp-contract/", import.meta.url);
const referencePath = new URL("reference-conversation-tools.v1.json", directory);
const native = JSON.parse(readFileSync(new URL("spawn-mcp-tools.v1.json", directory), "utf8")) as PublishedMcpCatalogue;
const kinds = (tool: PublishedMcpTool) => {
  const schema = tool.inputSchema as { properties: { target: { oneOf: { properties: { kind: { const: string } } }[] } } };
  return schema.properties.target.oneOf.map(branch => branch.properties.kind.const);
};
afterEach(() => vi.restoreAllMocks());

describe("explicit native and public reference conversation profiles", () => {
  it("preserves the workbench's exact seven-descriptor contract and rejects another component identity", () => {
    const profile = referenceConversationMcpProfile();
    expect(conversationContract(profile).sha256).toBe(CONVERSATION_CONTRACT_SHA256);
    expect(conversationContract(profile).tools).toHaveLength(7);
    expect(() => conversationContract({ ...profile, profile_id: "other.v1" }))
      .toThrow("CONVERSATION_CONTRACT_CHANGED");
    expect(() => conversationContract({ ...profile, component: "anotherRegistrar" }))
      .toThrow("CONVERSATION_CONTRACT_CHANGED");
    expect(() => conversationContract({ ...profile, schema_version: "unqualified.v1" }))
      .toThrow("CONVERSATION_CONTRACT_CHANGED");
  });

  it("reproduces the public component profile from its actual registrar without callbacks or network", () => {
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("MCP_PROFILE_NETWORK_FORBIDDEN");
    });
    const profile = referenceConversationMcpProfile();
    expect(profile.schema_version).toBe("spawn.mcp-reference-profile.v1");
    expect(profile.component).toBe("registerConversationTools");
    expect(profile.scopes).toEqual(["commissions:request", "conversations:read", "conversations:write"]);
    expect(profile.tools).toHaveLength(13);
    expect(profile.tools.filter(tool => !tool.required_host_capability)).toHaveLength(10);
    expect(profile.tools.filter(tool => tool.required_host_capability === "bull_funded_orders")).toHaveLength(3);
    const text = JSON.stringify(profile, null, 2) + "\n";
    if (process.env.SPAWN_WRITE_MCP_REFERENCE_PROFILE === "1") writeFileSync(referencePath, text);
    expect(readFileSync(referencePath, "utf8")).toBe(text);
    expect(network).not.toHaveBeenCalled();
  });

  it("makes the one native-only input extension explicit while retaining identical scopes and all other shared schemas", () => {
    const profile = referenceConversationMcpProfile();
    const mismatches: string[] = [];
    for (const tool of profile.tools) {
      const published = native.tools.find(item => item.name === tool.name);
      expect(published, tool.name).toBeDefined();
      expect(tool.required_scopes).toEqual(published!.required_scopes);
      if (!isDeepStrictEqual(tool.inputSchema, published!.inputSchema)) mismatches.push(tool.name);
    }
    expect(mismatches).toEqual(["spawn_open_conversation"]);
    expect(kinds(profile.tools.find(tool => tool.name === "spawn_open_conversation")!))
      .toEqual(["backroom", "installation"]);
    expect(kinds(native.tools.find(tool => tool.name === "spawn_open_conversation")!))
      .toEqual(["backroom", "public_room", "room", "installation"]);
  });

  it("keeps the executable public router on its qualified target forms", () => {
    const request = (target: unknown) => ({ idempotency_key: "profile-fixture", target });
    expect(conversationOpenSchema.safeParse(request({ kind: "backroom", alias: "index-09" })).success).toBe(true);
    expect(conversationOpenSchema.safeParse(request({ kind: "installation", installation_id: "fixture_installation" })).success).toBe(true);
    for (const target of [
      { kind: "public_room", room_id: "room_fixture" },
      { kind: "room", room_id: "room_fixture" },
      { kind: "room", room_id: "room_fixture", wake_installation_id: "fixture_installation" },
      { kind: "installation", installation_id: "fixture_installation",
        wake_host: { registration_id: "wake_host_" + "a".repeat(32), generation: 1 } },
    ]) expect(conversationOpenSchema.safeParse(request(target)).success).toBe(false);
  });
});
