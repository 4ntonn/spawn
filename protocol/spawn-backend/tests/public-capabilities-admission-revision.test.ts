import { describe, expect, it, vi } from "vitest";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import type { McpNamespacePort } from "../src/external-work/mcp-ports";
import { registerPublicCustodian } from "../src/external-work/public-custodian-mcp";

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

function mount(availability: string, admission_revision: number | null, extra: object = {}) {
  const page = {
    schema_version: "spawn.public-capabilities.v1",
    items: [{
      room_id: "room_owner", name: "Public room", manifest_sha256: null,
      campus_id: null, archetype: null, declared_capabilities: [], skills: [],
      services: [], verified_portfolio_count: 0, availability, admission_revision,
      commission: "unavailable", authorizes_charge: false, ...extra,
    }],
    next_cursor: null,
  };
  const fetch = vi.fn(async () => Response.json({ request_id: "request_fixture", data: page }));
  const directory = { idFromName: vi.fn((name: string) => name), get: () => ({ fetch }) };
  const register = vi.fn();
  const authenticate = vi.fn().mockResolvedValue(principal);
  registerPublicCustodian(register, directory as McpNamespacePort, principal, authenticate);
  const [, config, callback] = register.mock.calls.find(
    ([name]) => name === "spawn_find_public_capabilities",
  )!;
  return () => callback(config.inputSchema.parse({}));
}

describe("public capability availability and admission revision", () => {
  it("refuses an available room with no admission revision to pin", async () => {
    await expect(mount("available", null)()).rejects.toThrow();
  });

  it("refuses an unavailable room still naming an admission revision", async () => {
    await expect(mount("unavailable", 7)()).rejects.toThrow();
  });

  it("keeps coherent available and unavailable rooms", async () => {
    await expect(mount("available", 7)()).resolves.toMatchObject({
      structuredContent: { data: { items: [{ availability: "available", admission_revision: 7 }] } },
    });
    await expect(mount("unavailable", null)()).resolves.toMatchObject({
      structuredContent: { data: { items: [{ availability: "unavailable", admission_revision: null }] } },
    });
  });

  it("refuses a quote-required room with no manifest or service behind the quote", async () => {
    await expect(mount("unavailable", null, { commission: "quote_required" })()).rejects.toThrow();
  });

  it("keeps a quote-required room naming its manifest, capabilities, skills and services", async () => {
    await expect(mount("unavailable", null, {
      commission: "quote_required",
      manifest_sha256: "a".repeat(64),
      campus_id: "C01",
      archetype: "research",
      declared_capabilities: ["research.cited_findings"],
      skills: [{ skill_id: "research", version: 1, service_id: "inquiry" }],
      services: [{
        service_id: "inquiry", title: "Inquiry", base_price_micro_usd: "100",
        currency: "USDC", terms: "planning_defaults",
      }],
    })()).resolves.toMatchObject({
      structuredContent: { data: { items: [{ commission: "quote_required" }] } },
    });
  });
});
