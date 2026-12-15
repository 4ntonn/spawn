import { describe, expect, it } from "vitest";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";

function makeRead(stream: string): typeof fetch {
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
        unsupportedTemplates: [],
        contracts: { stream },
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
  };
  const responses: Record<string, unknown> = {
    "/api/v1": registry,
    "/api/v1/token-trade/plan": { kinds: ["purchase"], chains: ["solana"] },
    "/api/v1/templates?chain=solana": {
      chain: "solana",
      templates: [{ name: "arbiter_escrow", supported: true }],
    },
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
    "/api/v1/project-tokens": { blocks: [], tokens: [] },
  };
  return async (input) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    return path in responses
      ? Response.json(responses[path])
      : new Response(null, { status: 404 });
  };
}

describe("Bull capabilities stream contract presence", () => {
  it("does not publish streams for a blank-rendering stream value", async () => {
    for (const stream of ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007"]) {
      const view = await readBullCapabilities(makeRead(stream));
      expect(view.chains[0]?.streams, JSON.stringify(stream)).toBe(false);
    }
  });

  it("still publishes streams for a named stream contract", async () => {
    const view = await readBullCapabilities(makeRead("fixture"));
    expect(view.chains[0]?.streams).toBe(true);
  });
});
