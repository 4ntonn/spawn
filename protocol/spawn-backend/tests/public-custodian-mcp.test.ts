import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/server";
import catalogue from "../../catalogue/backroom-manifests.v1.json";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import type { McpNamespacePort } from "../src/external-work/mcp-ports";
import { publicCustodianInput, registerPublicCustodian } from "../src/external-work/public-custodian-mcp";

vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthError: class extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
}));

const principal: ExternalPrincipal = {
  owner_id: "owner_fixture", project_id: "project_fixture", bot_id: "bot_fixture",
  installation_id: "installation_fixture", grant_id: "grant_fixture", grant_epoch: 1,
  scopes: [], room_ids: [], job_ids: [], expires_at_ms: 4102444800000,
};
const manifest = catalogue.manifests.find(m => m.source_kind === "nativeTarget")!;
const room_id = "room_fixture_" + manifest.room_id.replace(/[^A-Za-z0-9_-]/g, "_");
const snapshot = { room_id, manifest_sha256: manifest.manifest_sha256, portfolio: [] };

function mount(source: unknown, current = principal, tool = "spawn_read_public_custodian") {
  const fetch = vi.fn(async () => Response.json({ request_id: "request_fixture", data: source }));
  const directory = { idFromName: vi.fn((name: string) => name), get: () => ({ fetch }) };
  const register = vi.fn();
  const authenticate = vi.fn().mockResolvedValueOnce(principal).mockResolvedValue(current);
  registerPublicCustodian(register, directory as McpNamespacePort, principal, authenticate);
  const [name, config, callback] = register.mock.calls.find(([name]) => name === tool)!;
  const call = (args: unknown) => callback(config.inputSchema.parse(args)) as Promise<CallToolResult>;
  return { name, config, call, fetch, directory };
}

describe("public Custodian MCP", () => {
  it("reads only canonical public evidence; the inquiry never leaves the projection", async () => {
    const { name, config, call, fetch, directory } = mount(snapshot);
    expect(name).toBe("spawn_read_public_custodian");
    expect(config.annotations.readOnlyHint).toBe(true);
    const response = await call({ room_id, inquiry: { question: "How much?" } });
    expect(directory.idFromName).toHaveBeenCalledWith("directory");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://internal.spawn/room_custodian",
      expect.objectContaining({ body: JSON.stringify({ id: room_id }) }));
    expect(response.structuredContent).toMatchObject({ data: {
      room_id, manifest_sha256: snapshot.manifest_sha256,
      draft_estimate: { binding: false, quote_required: true },
      authorizes_admission: false, authorizes_charge: false, authorizes_approval: false,
    } });
    expect(JSON.stringify(response)).not.toContain(principal.owner_id);
  });

  it("rejects owner selectors and never substitutes a private or missing snapshot", async () => {
    expect(publicCustodianInput.safeParse({ room_id, owner_id: principal.owner_id }).success).toBe(false);
    await expect(mount(null).call({ room_id })).rejects.toMatchObject({ code: "CUSTODIAN_NOT_FOUND" });
    await expect(mount({ ...snapshot, owner_id: principal.owner_id }).call({ room_id }))
      .rejects.toMatchObject({ code: "CUSTODIAN_UNAVAILABLE" });
  });

  it("drops the result if installation authority changed during the read", async () => {
    await expect(mount(snapshot, { ...principal, grant_epoch: 2 }).call({ room_id }))
      .rejects.toMatchObject({ code: "invalid_token" });
  });
});

describe("public capability discovery MCP", () => {
  const tool = "spawn_find_public_capabilities";
  it("retains a continuation for a filtered page without requesting another page", async () => {
    const page = { schema_version: "spawn.public-capabilities.v1", items: [], next_cursor: "6" };
    const { config, call, fetch } = mount(page, principal, tool);
    expect(config.annotations.readOnlyHint).toBe(true);
    const response = await call({ campus_id: "C01", cursor: "4", limit: 2 });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://internal.spawn/capabilities",
      expect.objectContaining({ body: JSON.stringify({ campus_id: "C01", cursor: 4, limit: 2 }) }));
    expect(response.structuredContent).toEqual({ data: page });
  });

  it("projects a public directory entry without inferring a service or quote", async () => {
    const page = {
      schema_version: "spawn.public-capabilities.v1",
      items: [{
        room_id, name: "Public room", manifest_sha256: null, campus_id: null, archetype: null,
        declared_capabilities: [], skills: [], services: [], verified_portfolio_count: 0,
        availability: "unavailable", admission_revision: null, commission: "unavailable",
        authorizes_charge: false,
      }],
      next_cursor: null,
    };
    const { call } = mount(page, principal, tool);
    expect((await call({})).structuredContent).toEqual({ data: page });
  });
});
