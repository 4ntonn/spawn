import { describe, expect, it } from "vitest";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";

function fixture(overrides: Record<string, unknown> = {}) {
  const source = "https://www.bull.family";
  const paths: string[] = [];
  const registry = {
    chains: [{ name: "Ethereum", status: "planned" }],
    supportedChains: [
      {
        key: "solana",
        name: "Solana",
        id: null,
        status: "live",
        stable: "USDC",
        gas: "SOL",
        deals: true,
        unsupportedTemplates: ["after_deal"],
        contracts: { stream: "fixture" },
      },
      {
        key: "near",
        name: "NEAR",
        id: null,
        status: "live",
        stable: "USDC",
        gas: "NEAR",
        deals: false,
        unsupportedTemplates: [],
        contracts: {},
      },
    ],
    connectivity: {
      chains: [
        {
          key: "solana",
          agreements: true,
          rfqMarket: true,
          bridge: true,
          agentIdentity: true,
        },
        {
          key: "near",
          agreements: false,
          rfqMarket: false,
          bridge: true,
          agentIdentity: true,
        },
      ],
      crossChain: [
        { a: "near", b: "solana", status: "live", assets: "stable only" },
        { a: "near", b: "ethereum", status: "planned", assets: "stable only" },
      ],
    },
  };
  const catalog = {
    chain: "solana",
    templates: [
      { name: "arbiter_escrow", supported: true },
      { name: "after_deal", supported: true },
      { name: "price_trigger", supported: false },
    ],
  };
  const responses: Record<string, unknown> = {
    "/api/v1": registry,
    "/api/v1/token-trade/plan": {
      kinds: ["purchase", "sale"],
      chains: ["solana", "near"],
    },
    "/api/v1/templates?chain=solana": catalog,
    "/api/x402/supported": {
      kinds: [
        {
          x402Version: 2,
          scheme: "bull-agreement",
          network: "eip155:8453",
          extra: {
            assetSymbol: "USDC",
            asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            assetDecimals: 6,
            maxWindowSeconds: 604800,
          },
        },
      ],
    },
    "/api/v1/project-tokens": {
      blocks: ["usd_invoice_token_paid"],
      tokens: [],
    },
    ...overrides,
  };
  const read: typeof fetch = async (input, init) => {
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.redirect).toBe("manual");
    const url = new URL(String(input));
    expect(url.origin).toBe(source);
    const path = url.pathname + url.search;
    paths.push(path);
    return path in responses
      ? Response.json(responses[path])
      : new Response(null, { status: 404 });
  };
  return { read, paths };
}

describe("Bull provider capability discovery", () => {
  it("intersects declared and per-chain support, including identity-only chains", async () => {
    const { read, paths } = fixture();
    const view = await readBullCapabilities(read);
    expect(view.chains[0]).toMatchObject({
      chain: "solana",
      templates: ["arbiter_escrow"],
      unavailable_templates: ["after_deal", "price_trigger"],
      streams: true,
    });
    expect(view.chains[1]).toMatchObject({
      chain: "near",
      agreements: false,
      templates: [],
      streams: false,
      bridge: true,
    });
    expect(paths).not.toContain("/api/v1/templates?chain=near");
    expect(view.planned_chains).toEqual(["Ethereum"]);
    expect(view.bridge_pairs).toEqual([
      { a: "near", b: "solana", status: "live", assets: "stable only" },
    ]);
    expect(view.registered_project_tokens).toBe(0);
    expect(view.x402[0]).toMatchObject({
      network: "eip155:8453",
      maximum_dispute_seconds: 604800,
    });
    expect(view.token_trade_plans.settlement_chains).toEqual(["solana"]);
    expect(view.funding_authority).toBe(false);
  });

  it("rejects cross-chain substitutions and malformed upstream registries", async () => {
    for (const entry of [
      { "/api/v1/templates?chain=solana": { chain: "base", templates: [] } },
      { "/api/v1": { supportedChains: [] } },
    ]) {
      await expect(
        readBullCapabilities(fixture(entry).read),
      ).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
  });
});
