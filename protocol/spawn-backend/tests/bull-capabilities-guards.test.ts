import { describe, expect, it, vi } from "vitest";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";

function makeFixture(overrides: Record<string, unknown> = {}) {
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
      chains: ["solana"],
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
  const read: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    if (!(path in responses)) return new Response(null, { status: 404 });
    const body = responses[path];
    return typeof body === "string"
      ? new Response(body, { headers: { "content-type": "application/json" } })
      : Response.json(body);
  };
  return { registry, catalog, read };
}

describe("readBullCapabilities cache isolation and duplicate registry guards", () => {
  it("isolates the default fetch cache from caller mutations", async () => {
    const { read } = makeFixture();
    const fetchSpy = vi.fn(read);
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const first = await readBullCapabilities();
      expect(first.funding_authority).toBe(false);
      expect(first.chains).toHaveLength(1);
      const callsAfterFirst = fetchSpy.mock.calls.length;

      // Mutate the returned object in-place; cached projection must remain intact.
      (first as { funding_authority: boolean }).funding_authority = true;
      first.chains.push({ ...first.chains[0], chain: "forged" });
      first.x402[0].asset_address = "0x0000000000000000000000000000000000000000";

      const second = await readBullCapabilities();
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
      expect(second.funding_authority).toBe(false);
      expect(second.chains).toHaveLength(1);
      expect(second.chains[0].chain).toBe("solana");
      expect(second.x402[0].asset_address).toBe(
        "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      );

      // Mutating the cached hit must also not affect subsequent hits.
      second.chains[0].templates.push("injected_template");
      const third = await readBullCapabilities();
      expect(third.chains[0].templates).toEqual(["arbiter_escrow"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects conflicting or duplicate template entries in per-chain template catalogs", async () => {
    for (const templates of [
      [
        { name: "arbiter_escrow", supported: true },
        { name: "arbiter_escrow", supported: false },
      ],
      [
        { name: "arbiter_escrow", supported: true },
        { name: "arbiter_escrow", supported: true },
      ],
    ]) {
      const { read } = makeFixture({
        "/api/v1/templates?chain=solana": { chain: "solana", templates },
      });
      await expect(readBullCapabilities(read)).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
  });

  it("rejects duplicate chain keys in supportedChains or connectivity.chains", async () => {
    const base = makeFixture();
    const dupSupported = structuredClone(base.registry);
    dupSupported.supportedChains.push({
      ...dupSupported.supportedChains[0],
      deals: false,
    });
    await expect(
      readBullCapabilities(makeFixture({ "/api/v1": dupSupported }).read),
    ).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });

    const dupConnectivity = structuredClone(base.registry);
    dupConnectivity.connectivity.chains.push({
      ...dupConnectivity.connectivity.chains[0],
      agreements: false,
    });
    await expect(
      readBullCapabilities(makeFixture({ "/api/v1": dupConnectivity }).read),
    ).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });

  it("rejects duplicate x402 kinds sharing the same scheme and network", async () => {
    const dupX402 = {
      kinds: [
        {
          x402Version: 1,
          scheme: "exact",
          network: "eip155:8453",
          extra: {
            assetSymbol: "USDC",
            asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            assetDecimals: 6,
            maxWindowSeconds: 86400,
          },
        },
        {
          x402Version: 1,
          scheme: "exact",
          network: "eip155:8453",
          extra: {
            assetSymbol: "FAKE",
            asset: "0x0000000000000000000000000000000000000001",
            assetDecimals: 18,
            maxWindowSeconds: 86400,
          },
        },
      ],
    };
    await expect(
      readBullCapabilities(makeFixture({ "/api/x402/supported": dupX402 }).read),
    ).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });

  it("rejects duplicate cross-chain bridge pairs", async () => {
    for (const crossChain of [
      [
        { a: "solana", b: "ethereum", status: "live", assets: "USDC only" },
        { a: "solana", b: "ethereum", status: "live", assets: "USDC only" },
      ],
      [
        { a: "solana", b: "ethereum", status: "live", assets: "stable only" },
        { a: "solana", b: "ethereum", status: "live", assets: "USDC only" },
      ],
    ]) {
      const registry = makeTwoChainRegistry(crossChain);
      await expect(
        readBullCapabilities(makeFixture({ "/api/v1": registry }).read),
      ).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
  });

  it("accepts distinct cross-chain bridge pairs", async () => {
    const registry = makeTwoChainRegistry([
      { a: "solana", b: "ethereum", status: "live", assets: "USDC only" },
      { a: "ethereum", b: "solana", status: "live", assets: "USDC only" },
    ]);
    const result = await readBullCapabilities(
      makeFixture({ "/api/v1": registry }).read,
    );
    expect(result.bridge_pairs).toHaveLength(2);
  });

  it("rejects duplicate registry chain names", async () => {
    for (const chains of [
      [
        { name: "Ethereum", status: "planned" },
        { name: "Ethereum", status: "planned" },
      ],
      [
        { name: "Ethereum", status: "planned" },
        { name: "Ethereum", status: "live" },
      ],
    ]) {
      const { registry } = makeFixture();
      await expect(
        readBullCapabilities(
          makeFixture({ "/api/v1": { ...registry, chains } }).read,
        ),
      ).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
    const { registry } = makeFixture();
    const result = await readBullCapabilities(
      makeFixture({
        "/api/v1": {
          ...registry,
          chains: [
            { name: "Ethereum", status: "planned" },
            { name: "Base", status: "planned" },
          ],
        },
      }).read,
    );
    expect(result.planned_chains).toEqual(["Ethereum", "Base"]);
  });

  it("rejects duplicate or non-positive supported chain ids", async () => {
    const withBase = (id: number) => {
      const registry = makeTwoChainRegistry([]);
      registry.supportedChains.push({
        key: "base",
        name: "Base",
        id,
        status: "live",
        stable: "USDC",
        gas: "ETH",
        deals: false,
        unsupportedTemplates: [],
        contracts: {},
      });
      registry.connectivity.chains.push({
        key: "base",
        agreements: false,
        rfqMarket: false,
        bridge: true,
        agentIdentity: false,
      });
      return registry;
    };
    // Ethereum already carries id 1 in the two-chain registry: a second
    // live entry under another key naming the same chain id is a
    // conflicting registry, not a second chain.
    await expect(
      readBullCapabilities(makeFixture({ "/api/v1": withBase(1) }).read),
    ).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
    for (const id of [0, -1]) {
      await expect(
        readBullCapabilities(makeFixture({ "/api/v1": withBase(id) }).read),
      ).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
    const result = await readBullCapabilities(
      makeFixture({ "/api/v1": withBase(8453) }).read,
    );
    expect(result.chains.map((chain) => chain.chain_id)).toEqual([
      null,
      1,
      8453,
    ]);
  });

  it("rejects a self-pair in cross-chain bridge pairs", async () => {
    const registry = makeTwoChainRegistry([
      { a: "solana", b: "solana", status: "live", assets: "USDC only" },
    ]);
    await expect(
      readBullCapabilities(makeFixture({ "/api/v1": registry }).read),
    ).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });
});

function makeTwoChainRegistry(
  crossChain: Array<{ a: string; b: string; status: string; assets: string }>,
) {
  const { registry } = makeFixture();
  return {
    ...registry,
    supportedChains: [
      ...registry.supportedChains,
      {
        key: "ethereum",
        name: "Ethereum",
        id: 1,
        status: "live",
        stable: "USDC",
        gas: "ETH",
        deals: false,
        unsupportedTemplates: [],
        contracts: {},
      },
    ],
    connectivity: {
      ...registry.connectivity,
      chains: [
        ...registry.connectivity.chains,
        {
          key: "ethereum",
          agreements: false,
          rfqMarket: false,
          bridge: true,
          agentIdentity: false,
        },
      ],
      crossChain,
    },
  };
}


describe("bull registry duplicate JSON keys", () => {
  it("refuses a registry response carrying two supportedChains values", async () => {
    const { registry } = makeFixture();
    // JSON.parse keeps only the last duplicate, so the empty first
    // supportedChains would be silently discarded and the registry
    // qualified as the second value; a reader that keeps the first sees
    // a different registry. The sibling Bull hiring-evidence reader
    // already refuses duplicate keys via parseCommissioningJson.
    const raw =
      '{"supportedChains":[],' + JSON.stringify(registry).slice(1);
    const fixture = makeFixture({ "/api/v1": raw });
    await expect(readBullCapabilities(fixture.read)).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });
});

describe("bull x402 kind bounds", () => {
  const kind = (x402Version: number, assetDecimals: number) => ({
    kinds: [
      {
        x402Version,
        scheme: "bull-agreement",
        network: "eip155:8453",
        extra: {
          assetSymbol: "USDC",
          asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          assetDecimals,
          maxWindowSeconds: 604800,
        },
      },
    ],
  });

  it.each([
    [0, 6],
    [-3, 6],
    [2, 256],
  ])("rejects version %s with %s decimals", async (version, decimals) => {
    const fixture = makeFixture({ "/api/x402/supported": kind(version, decimals) });
    await expect(readBullCapabilities(fixture.read)).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });

  it("accepts a valid kind", async () => {
    const fixture = makeFixture({ "/api/x402/supported": kind(2, 6) });
    await expect(readBullCapabilities(fixture.read)).resolves.toBeDefined();
  });
});

describe("bull registry label text", () => {
  // The label pattern admits spaces, dots, underscores and hyphens, so a
  // provider label of only those characters ("   ", "...", "---") names
  // no chain or asset yet is published verbatim, and a padded label
  // ("Base ") slips past the exact-match duplicate registry-name check
  // as a second entry for the same displayed name. The assets field in
  // the same schema already refuses blank-rendering text.
  const withRegistry = (mutate: (registry: any) => void) => {
    const { registry } = makeFixture();
    const copy = structuredClone(registry) as any;
    mutate(copy);
    return makeFixture({ "/api/v1": copy });
  };

  it.each([
    ["blank planned chain name", (r: any) => (r.chains[0].name = "   ")],
    ["punctuation-only planned chain name", (r: any) => (r.chains[0].name = "...")],
    ["padded supported chain name", (r: any) => (r.supportedChains[0].name = "Solana ")],
    ["punctuation-only stable label", (r: any) => (r.supportedChains[0].stable = "---")],
    ["blank gas label", (r: any) => (r.supportedChains[0].gas = " ")],
  ])("rejects a %s", async (_name, mutate) => {
    const fixture = withRegistry(mutate as (registry: any) => void);
    await expect(readBullCapabilities(fixture.read)).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });

  it("rejects a padded x402 asset symbol", async () => {
    const fixture = makeFixture({
      "/api/x402/supported": {
        kinds: [
          {
            x402Version: 2,
            scheme: "bull-agreement",
            network: "eip155:8453",
            extra: {
              assetSymbol: " USDC",
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              assetDecimals: 6,
              maxWindowSeconds: 604800,
            },
          },
        ],
      },
    });
    await expect(readBullCapabilities(fixture.read)).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });

  it("rejects repeated internal whitespace evading the duplicate-name check", async () => {
    const fixture = withRegistry((r: any) => {
      r.chains = [
        { name: "Base Sepolia", status: "planned" },
        { name: "Base  Sepolia", status: "planned" },
      ];
    });
    await expect(readBullCapabilities(fixture.read)).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
  });

  it("accepts labels with internal spaces", async () => {
    const fixture = withRegistry((r: any) => {
      r.chains[0].name = "Base Sepolia";
      r.supportedChains[0].stable = "USD Coin";
    });
    await expect(readBullCapabilities(fixture.read)).resolves.toBeDefined();
  });
});
