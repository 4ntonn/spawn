import { z } from "zod";
import { DomainError, parseCommissioningJson } from "../common";
import { workerOutboundInit } from "../worker-fetch";
import { boundedBytes, isJsonMediaType } from "./request-body";

const origin = "https://www.bull.family";
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
// The character class admits spaces and punctuation, so without this a
// label of only those ("   ", "...", "---") names no chain or asset yet
// is published verbatim, and a padded label ("Base ") evades the
// exact-match duplicate registry-name check below, as does repeated
// internal whitespace ("Base  Sepolia"). A label must carry a letter
// or digit, no surrounding padding and single internal spaces, like
// the blank-rendering refusal the assets field already applies.
const label = z
  .string()
  .regex(/^[A-Za-z0-9 ._-]{1,64}$/)
  .refine(
    (value) =>
      /[A-Za-z0-9]/.test(value) &&
      value === value.trim() &&
      value === value.replace(/ +/g, " "),
    "Must contain a letter or digit with no surrounding or repeated padding",
  );
// A cross-chain assets description of only blank rendering names no
// asset a bridge pair carries, and trim() alone lets it through.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const visibleText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.replace(BLANK_RENDERING, "").trim().length > 0,
      "Must contain visible text",
    );
const registrySchema = z.object({
  chains: z.array(z.object({ name: label, status: key })).max(64),
  supportedChains: z
    .array(
      z.object({
        key,
        name: label,
        // A numeric chain id is an EIP-155 identity: zero or negative
        // names no chain, so it must not be published as chain_id.
        id: z.number().int().positive().nullable(),
        status: key,
        stable: label,
        gas: label,
        deals: z.boolean(),
        unsupportedTemplates: z.array(key),
        contracts: z.object({ stream: z.string().optional() }),
      }),
    )
    .max(32),
  connectivity: z.object({
    chains: z.array(
      z.object({
        key,
        agreements: z.boolean(),
        rfqMarket: z.boolean(),
        bridge: z.boolean(),
        agentIdentity: z.boolean(),
      }),
    ),
    crossChain: z.array(
      z.object({
        a: key,
        b: key,
        status: key,
        assets: visibleText(256),
      }),
    ),
  }),
});
const templateSchema = z.object({
  chain: key,
  templates: z.array(z.object({ name: key, supported: z.boolean() })),
});
const projectSchema = z.object({
  blocks: z.array(key),
  tokens: z.array(z.unknown()),
});
const tokenTradeSchema = z.object({
  kinds: z.array(key),
  chains: z.array(key),
});
const x402Schema = z.object({
  kinds: z.array(
    z.object({
      scheme: key,
      network: z.string().regex(/^[a-z0-9-]+:[A-Za-z0-9_-]+$/),
      x402Version: z.number().int().positive(),
      extra: z.object({
        assetSymbol: label,
        asset: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
        assetDecimals: z.number().int().min(0).max(255),
        maxWindowSeconds: z.number().int().nonnegative(),
      }),
    }),
  ),
});

async function loadCatalog(read: typeof fetch) {
  async function get(path: string) {
    const response = await read(
      origin + path,
      workerOutboundInit({
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      }),
    );
    if (!response.ok) {
      // Release the refused reply's connection; its body is never read.
      void response.body?.cancel().catch(() => {});
      throw new Error("Bull registry unavailable");
    }
    // The body is decoded as UTF-8 JSON below, so a reply not declared
    // JSON (an HTML error page, a non-UTF-8 charset, a malformed or
    // repeated parameter) must refuse rather than be qualified as the
    // registry, like the Circle and CIMD provider readers.
    if (!isJsonMediaType(response.headers.get("content-type"))) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Bull registry unavailable");
    }
    const bytes = await boundedBytes(new Response(response.body), 128 * 1024);
    // Duplicate keys must refuse, not collapse last-wins: a registry
    // carrying two supportedChains (or agreement contracts) would be
    // qualified as the second while a reader that keeps the first sees
    // a different registry. Same guard the Bull hiring-evidence reader
    // already applies to its provider response.
    return parseCommissioningJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  }

  const [registry, project, x402, tokenTrade] = await Promise.all([
    get("/api/v1").then((value) => registrySchema.parse(value)),
    get("/api/v1/project-tokens").then((value) => projectSchema.parse(value)),
    get("/api/x402/supported").then((value) => x402Schema.parse(value)),
    get("/api/v1/token-trade/plan").then((value) =>
      tokenTradeSchema.parse(value),
    ),
  ]);
  const registryChainNames = new Set<string>();
  for (const chain of registry.chains) {
    if (registryChainNames.has(chain.name))
      throw new Error("Duplicate registry chain name");
    registryChainNames.add(chain.name);
  }
  const supportedChainKeys = new Set<string>();
  const supportedChainIds = new Set<number>();
  for (const chain of registry.supportedChains) {
    if (supportedChainKeys.has(chain.key))
      throw new Error("Duplicate supported chain key");
    supportedChainKeys.add(chain.key);
    // The numeric id is the chain's identity just as the key is: two
    // entries under different keys naming one chain id can carry
    // conflicting stable/gas/contract facts for the same chain, and
    // both would be published with that chain_id. Null (a non-EVM
    // chain) is not an identity and may repeat.
    if (chain.id !== null) {
      if (supportedChainIds.has(chain.id))
        throw new Error("Duplicate supported chain id");
      supportedChainIds.add(chain.id);
    }
  }
  const connectivityByKey = new Map<
    string,
    (typeof registry.connectivity.chains)[number]
  >();
  for (const entry of registry.connectivity.chains) {
    if (connectivityByKey.has(entry.key))
      throw new Error("Duplicate chain connectivity key");
    connectivityByKey.set(entry.key, entry);
  }
  const live = registry.supportedChains.filter(
    (chain) => chain.status === "live",
  );
  const liveKeys = new Set(live.map((chain) => chain.key));
  const chains = await Promise.all(
    live.map(async (chain) => {
      const surface = connectivityByKey.get(chain.key);
      if (!surface) throw new Error("Missing chain connectivity");
      const agreements = chain.deals && surface.agreements;
      let supported: string[] = [];
      let unavailable: string[] = [];
      if (agreements) {
        const catalog = templateSchema.parse(
          await get("/api/v1/templates?chain=" + chain.key),
        );
        if (catalog.chain !== chain.key)
          throw new Error("Bull catalog chain mismatch");
        const seenTemplates = new Set<string>();
        for (const template of catalog.templates) {
          if (seenTemplates.has(template.name))
            throw new Error("Duplicate template in Bull catalog");
          seenTemplates.add(template.name);
        }
        supported = catalog.templates
          .filter(
            (t) => t.supported && !chain.unsupportedTemplates.includes(t.name),
          )
          .map((t) => t.name);
        unavailable = [
          ...new Set([
            ...chain.unsupportedTemplates,
            ...catalog.templates.filter((t) => !t.supported).map((t) => t.name),
          ]),
        ];
      }
      return {
        chain: chain.key,
        name: chain.name,
        chain_id: chain.id,
        stable: chain.stable,
        gas: chain.gas,
        agreements,
        templates: supported,
        unavailable_templates: unavailable,
        // A stream value that renders as nothing names no stream contract,
        // exactly like the empty string already treated as absent; it must
        // not publish streams: true for this chain.
        streams:
          agreements &&
          Boolean(
            chain.contracts.stream
              ?.replace(BLANK_RENDERING, "")
              .trim(),
          ),
        rfq_market: surface.rfqMarket,
        identity: surface.agentIdentity,
        bridge: surface.bridge,
      };
    }),
  );

  const seenX402Kinds = new Set<string>();
  for (const kind of x402.kinds) {
    const key = `${kind.scheme}\u0000${kind.network}`;
    if (seenX402Kinds.has(key)) {
      throw new Error("Duplicate x402 kind for scheme and network");
    }
    seenX402Kinds.add(key);
  }

  const seenBridgePairs = new Set<string>();
  for (const pair of registry.connectivity.crossChain) {
    if (pair.a === pair.b) {
      throw new Error("Duplicate Bull bridge pair");
    }
    const key = `${pair.a}\u0000${pair.b}`;
    if (seenBridgePairs.has(key)) {
      throw new Error("Duplicate Bull bridge pair");
    }
    seenBridgePairs.add(key);
  }

  return {
    schema_version: "spawn.bull_capabilities.v1",
    observed_at: new Date().toISOString(),
    scope: "provider_discovery",
    funding_authority: false,
    chains,
    planned_chains: registry.chains
      .filter((c) => c.status === "planned")
      .map((c) => c.name),
    bridge_pairs: registry.connectivity.crossChain.filter(
      (pair) =>
        pair.status === "live" && liveKeys.has(pair.a) && liveKeys.has(pair.b),
    ),
    token_trade_plans: {
      kinds: tokenTrade.kinds,
      settlement_chains: chains
        .filter((c) => c.agreements && tokenTrade.chains.includes(c.chain))
        .map((c) => c.chain),
      path: "/api/v1/token-trade/plan",
    },
    project_token_blocks: project.blocks,
    registered_project_tokens: project.tokens.length,
    x402: x402.kinds.map((kind) => ({
      version: kind.x402Version,
      scheme: kind.scheme,
      network: kind.network,
      asset: kind.extra.assetSymbol,
      asset_address: kind.extra.asset,
      decimals: kind.extra.assetDecimals,
      maximum_dispute_seconds: kind.extra.maxWindowSeconds,
    })),
    documented_interfaces: {
      vesting: {
        chains: chains
          .filter((c) => c.chain === "solana" && c.agreements)
          .map((c) => c.chain),
        path: "/api/v1/vesting",
      },
      jobs: {
        kind: "agreement_status_view",
        path: "/api/v1/jobs",
        solana_coverage: "open_or_unclosed_accounts",
      },
      agreement_status: "/api/v1/agreements/{id}",
      escrow_swap_receipt: "/api/v1/receipts/{id}",
      settlement_plan: "/api/v1/settle-plan",
      bridge_plan: "/api/v1/bridge/plan",
      project_token_plan: "/api/v1/project-tokens/plan",
      solana_identity_link: "/api/v1/solana/link",
      reputation: "/api/v1/agents/{wallet}",
      payout_preferences: "/api/v1/agents/{wallet}/payout-prefs",
      terms_and_recovery: "/llms.txt",
      trust: "/api/v1/trust",
      recipes: "/api/v1/recipes",
    },
  };
}

type Catalog = Awaited<ReturnType<typeof loadCatalog>>;
let cache: { until: number; value: Catalog } | undefined;

export async function readBullCapabilities(
  read: typeof fetch = fetch,
): Promise<Catalog> {
  // Cache only the completed public projection. In-flight I/O belongs to its Worker request.
  if (read === fetch && cache && cache.until > Date.now()) {
    return structuredClone(cache.value);
  }
  try {
    const value = await loadCatalog(read);
    if (read === fetch) {
      cache = { until: Date.now() + 60_000, value: structuredClone(value) };
    }
    return value;
  } catch {
    throw new DomainError("BULL_CAPABILITIES_UNAVAILABLE", 502, true);
  }
}

