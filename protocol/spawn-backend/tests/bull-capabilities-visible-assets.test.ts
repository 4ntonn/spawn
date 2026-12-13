import { describe, expect, it } from "vitest";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function reader(assets: string): typeof fetch {
  const responses: Record<string, unknown> = {
    "/api/v1": {
      chains: [],
      supportedChains: [],
      connectivity: {
        chains: [],
        crossChain: [{ a: "near", b: "solana", status: "live", assets }],
      },
    },
    "/api/v1/project-tokens": { blocks: [], tokens: [] },
    "/api/x402/supported": { kinds: [] },
    "/api/v1/token-trade/plan": { kinds: [], chains: [] },
  };
  return async (input) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    return path in responses
      ? Response.json(responses[path])
      : new Response(null, { status: 404 });
  };
}

describe("bull capabilities cross-chain assets visibility", () => {
  it("accepts a visible assets description", async () => {
    const view = await readBullCapabilities(reader("stable only"));
    expect(view.bridge_pairs).toEqual([]);
  });

  it("refuses a blank-rendering assets description", async () => {
    for (const blank of BLANK) {
      await expect(readBullCapabilities(reader(blank))).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
  });
});
