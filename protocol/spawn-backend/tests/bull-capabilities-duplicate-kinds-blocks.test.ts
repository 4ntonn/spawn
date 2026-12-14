import { describe, expect, it } from "vitest";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";

function fixture(overrides: Record<string, unknown> = {}) {
  const responses: Record<string, unknown> = {
    "/api/v1": {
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
        ],
        crossChain: [],
      },
    },
    "/api/v1/templates?chain=solana": {
      chain: "solana",
      templates: [{ name: "arbiter_escrow", supported: true }],
    },
    "/api/v1/token-trade/plan": { kinds: ["purchase", "sale"], chains: ["solana"] },
    "/api/v1/project-tokens": { blocks: ["usd_invoice_token_paid"], tokens: [] },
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
    ...overrides,
  };
  const read: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    if (!(path in responses)) return new Response(null, { status: 404 });
    return Response.json(responses[path]);
  };
  return read;
}

describe("bull capabilities duplicate kinds and blocks", () => {
  it("refuses a duplicated token-trade kind or project-token block", async () => {
    const ok = await readBullCapabilities(fixture());
    expect(ok.token_trade_plans.kinds).toEqual(["purchase", "sale"]);
    await expect(
      readBullCapabilities(
        fixture({
          "/api/v1/token-trade/plan": {
            kinds: ["purchase", "purchase"],
            chains: ["solana"],
          },
        }),
      ),
    ).rejects.toThrow("Duplicate token trade kind");
    await expect(
      readBullCapabilities(
        fixture({
          "/api/v1/project-tokens": {
            blocks: ["usd_invoice_token_paid", "usd_invoice_token_paid"],
            tokens: [],
          },
        }),
      ),
    ).rejects.toThrow("Duplicate project token block");
  });
});
