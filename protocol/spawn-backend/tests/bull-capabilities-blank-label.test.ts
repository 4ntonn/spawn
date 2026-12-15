import { describe, expect, it } from "vitest";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";

function fixture(mutate: (responses: Record<string, any>) => void) {
  const responses: Record<string, any> = {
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
        ],
        crossChain: [],
      },
    },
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
  mutate(responses);
  const read: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    return path in responses
      ? Response.json(responses[path])
      : new Response(null, { status: 404 });
  };
  return read;
}

describe("Bull registry labels and numbers", () => {
  it("refuses a label of only spaces or punctuation", async () => {
    for (const name of ["   ", "...", " - "]) {
      const read = fixture((responses) => {
        responses["/api/v1"].supportedChains[0].name = name;
      });
      await expect(readBullCapabilities(read)).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
      });
    }
  });

  it("still publishes the valid registry", async () => {
    await expect(readBullCapabilities(fixture(() => {}))).resolves.toMatchObject(
      { schema_version: "spawn.bull_capabilities.v1" },
    );
  });
});
