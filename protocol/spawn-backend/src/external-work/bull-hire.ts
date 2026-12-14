import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import bs58 from "bs58";
import { z } from "zod";
import { assert, DomainError, hash, parseCommissioningJson } from "../common";
import { workerOutboundInit } from "../worker-fetch";
import { BullProviderRateLimited } from "./bull-provider-rate";
import type { AgentConversationStore } from "./agent-conversations";
import { idSchema } from "./contracts";
import { boundedBytes, isJsonMediaType } from "./request-body";

// Deployment identities from Bull's /api/v1/trust and each chain's native stablecoin.
// A changed deployment requires a new pin before this host accepts its preview.
export const bullHireChains = {
  base: {
    id: 8453,
    asset: "usdc",
    token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    agreement: "0x6d2497add067d06490b6d9ed2a1f80710b4ec404",
  },
  arc: {
    id: 5042,
    asset: "usdc",
    token: "0x3600000000000000000000000000000000000000",
    agreement: "0x502035b1d7951e7827add7e7fcbfcbbafa3f77ca",
  },
  elysium: {
    id: 99901,
    asset: "usdc",
    token: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
    agreement: "0xcf509c2eabbdf00870d731523cdc5469274d8c65",
  },
  robinhood: {
    id: 4663,
    asset: "usdg",
    token: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
    agreement: "0x68ea365b103f98392b1e5be9f38d4ad47b5178ed",
  },
  solana: {
    id: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "usdc",
    token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    agreement: "6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf",
  },
} as const;
const wallet = z.string().min(32).max(44);
export const bullHireInput = z
  .object({
    conversation_id: idSchema,
    draft_id: idSchema,
    transcript_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    chain: z.enum(["base", "arc", "elysium", "robinhood", "solana"]),
    payer: wallet,
    payee: wallet,
    arbiter: wallet,
    expiry_hours: z.number().int().min(1).max(8760),
    allow_bull_quote: z.literal(true),
  })
  .strict();
type Input = z.infer<typeof bullHireInput>;
type Conversation = ReturnType<AgentConversationStore["read"]>;

export function prepareBullHire(
  conversation: Conversation,
  initiator: string,
  input: Input,
) {
  const { draft } = conversation;
  assert(
    conversation.opened_by.installation_id === initiator,
    "BULL_HIRE_INITIATOR_REQUIRED",
    403,
  );
  assert(
    draft &&
      draft.draft_id === input.draft_id &&
      draft.status === "draft" &&
      draft.job_id === null &&
      !draft.spends &&
      !draft.submitted,
    "BULL_HIRE_UNFUNDED_DRAFT_REQUIRED",
    409,
  );
  assert(
    conversation.transcript_hash === input.transcript_hash &&
      draft.transcript_hash === input.transcript_hash,
    "CONVERSATION_TRANSCRIPT_CHANGED",
    409,
  );
  const agreements = conversation.agreements.filter(
    (a) => a.transcript_hash === input.transcript_hash,
  );
  assert(
    draft.agreement === "both_installations" &&
      agreements.some((a) => a.installation_id === initiator) &&
      agreements.some((a) => a.installation_id !== initiator),
    "BULL_HIRE_COUNTERPARTY_REQUIRED",
    409,
  );

  const config = bullHireChains[input.chain];
  const micro =
    config.asset === "usdg"
      ? draft.proposal.proposed_micro_usdg
      : draft.proposal.proposed_micro_usdc;
  assert(micro && BigInt(micro) > 0n, "BULL_HIRE_DRAFT_CURRENCY_REQUIRED", 409);
  const units = BigInt(micro);
  const fraction = (units % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  const amount =
    (units / 1_000_000n).toString() + (fraction ? "." + fraction : "");
  const parties = [input.payer, input.payee, input.arbiter].map((address) => {
    if (input.chain === "solana") {
      assert(
        /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) &&
          bs58.decode(address).length === 32 &&
          address !== "1".repeat(32),
        "BULL_HIRE_INVALID_WALLET",
        422,
      );
      return address;
    }
    assert(
      /^0x[0-9a-fA-F]{40}$/.test(address) && !/^0x0{40}$/.test(address),
      "BULL_HIRE_INVALID_WALLET",
      422,
    );
    return address.toLowerCase();
  });
  // The pinned stablecoin and agreement deployment are not wallets. The Base
  // signer already refuses them; an escrow naming one could never be settled.
  assert(
    parties.every(
      (address) => address !== config.token && address !== config.agreement,
    ),
    "BULL_HIRE_INVALID_WALLET",
    422,
  );
  assert(
    new Set(parties).size === 3,
    "BULL_HIRE_DISTINCT_WALLETS_REQUIRED",
    422,
  );
  const [payer, payee, arbiter] = parties;
  const request = {
    template: "arbiter_escrow",
    chain: input.chain,
    asset: config.asset,
    amount,
    payer,
    payee,
    arbiter,
    expiryHours: input.expiry_hours,
  } as const;
  const commitment = hash({
    schema: "spawn.bull-hire-preview.v1",
    draft,
    request,
  });
  return { request: { ...request, terms: commitment }, micro };
}

export function bullTermsHash(
  chain: keyof typeof bullHireChains,
  terms: string,
) {
  const hex =
    chain === "solana"
      ? hash(terms).slice(7)
      : bytesToHex(keccak_256(new TextEncoder().encode(terms)));
  return "0x" + hex;
}
type Plan = ReturnType<typeof prepareBullHire>;
const transaction = z.object({
  chainId: z.union([z.number(), z.string()]),
  from: z.string(),
  to: z.string().optional(),
  data: z.string().optional(),
  value: z.string().optional(),
  feePayer: z.string().optional(),
});
const quoteSchema = z.object({
  chainId: z.union([z.number(), z.string()]),
  agreement: z.string(),
  termsHash: z.string(),
  amountRaw: z.string().optional(),
  asset: z.string().optional(),
  cluster: z.string().optional(),
  feeUsd: z.number().nonnegative(),
  // Seconds, like the sibling planner schema in bull-base-order-quote.ts
  // and the observation state schema: an expiry past the safe-integer
  // range cannot name an exact second, yet quoteExpiresAt is only
  // compared against now and then returned verbatim as
  // quote_expires_at_seconds, so an unsafe value would present a quote
  // as valid until a time no reader can represent exactly.
  expiresAt: z.number().int().positive().safe(),
  quoteExpiresAt: z.number().int().positive().safe(),
  steps: z
    .array(z.object({ name: z.string(), transaction }))
    .min(1)
    .max(2),
});

export async function readBullHireQuote(plan: Plan, read: typeof fetch = fetch) {
  const { request, micro } = plan;
  let response: Response, raw: unknown;
  try {
    response = await read(
      "https://www.bull.family/api/v1/templates",
      workerOutboundInit({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(10_000),
      }),
    );
    if (!response.ok) {
      // Release the refused reply's connection; its body is never read.
      void response.body?.cancel().catch(() => {});
      throw new Error("Bull planner unavailable");
    }
    // The body is decoded as UTF-8 JSON below, so a reply not declared
    // JSON (an HTML error page, a non-UTF-8 charset, a malformed or
    // repeated parameter) must refuse rather than be checked as the
    // quote, like the Circle and CIMD provider readers.
    if (!isJsonMediaType(response.headers.get("content-type"))) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Bull planner unavailable");
    }
    const bytes = await boundedBytes(new Response(response.body), 128 * 1024);
    // Duplicate keys must refuse, not collapse last-wins: a quote
    // carrying two amountRaw or termsHash values would be checked as
    // the second while a reader that keeps the first sees different
    // quote terms than the ones checked against the plan.
    raw = parseCommissioningJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch (error) {
    if (error instanceof BullProviderRateLimited)
      throw new DomainError("BULL_PROVIDER_RATE_LIMITED", 429, true, "Bull provider rate limited", {
        retryable: true, details: { retry_at_ms: error.retryAtMs, ...(error.reason ? { reason: error.reason } : {}) },
      });
    throw new DomainError("BULL_HIRE_PLANNER_UNAVAILABLE", 502, true);
  }
  const parsed = quoteSchema.safeParse(raw);
  assert(parsed.success, "BULL_HIRE_QUOTE_MISMATCH", 502);
  const quote = parsed.data,
    config = bullHireChains[request.chain],
    isSolana = request.chain === "solana";
  const agreement = isSolana ? quote.agreement : quote.agreement.toLowerCase();
  const now = Date.now() / 1000;
  assert(
    agreement === config.agreement &&
      quote.chainId === config.id &&
      quote.termsHash === bullTermsHash(request.chain, request.terms) &&
      quote.quoteExpiresAt > now &&
      Math.abs(quote.expiresAt - now - request.expiryHours * 3600) <= 60,
    "BULL_HIRE_QUOTE_MISMATCH",
    502,
  );
  const create = quote.steps.at(-1)!;
  assert(
    create.name === "createAgreement" &&
      create.transaction.chainId === config.id,
    "BULL_HIRE_QUOTE_MISMATCH",
    502,
  );
  if (isSolana) {
    assert(
      quote.steps.length === 1 &&
        quote.cluster === "mainnet-beta" &&
        quote.asset === config.token &&
        quote.amountRaw === micro &&
        create.transaction.from === request.payer &&
        create.transaction.feePayer === request.payer,
      "BULL_HIRE_QUOTE_MISMATCH",
      502,
    );
  } else {
    const approval = quote.steps[0];
    const allowance =
      "0x095ea7b3" +
      agreement.slice(2).padStart(64, "0") +
      BigInt(micro).toString(16).padStart(64, "0");
    assert(
      quote.steps.length === 2 &&
        approval.name === "approve" &&
        approval.transaction.chainId === config.id &&
        approval.transaction.from.toLowerCase() === request.payer &&
        approval.transaction.value === "0" &&
        approval.transaction.to?.toLowerCase() === config.token &&
        approval.transaction.data?.toLowerCase() === allowance &&
        create.transaction.from.toLowerCase() === request.payer &&
        create.transaction.to?.toLowerCase() === agreement,
      "BULL_HIRE_QUOTE_MISMATCH",
      502,
    );
  }
  // Only display metadata. Wallet verification of every instruction, party, fee
  // and condition belongs to a future funding operation with its own authority.
  return {
    schema_version: "spawn.bull-hire-preview.v1",
    status: "unfunded_preview",
    asset: config.asset,
    chain: request.chain,
    amount: request.amount,
    payer: request.payer,
    payee: request.payee,
    arbiter: request.arbiter,
    commitment: request.terms,
    terms_hash: quote.termsHash,
    agreement_contract: agreement,
    fee_usd: quote.feeUsd,
    quote_expires_at_seconds: quote.quoteExpiresAt,
    agreement_expires_at_seconds: quote.expiresAt,
    requires_owner_funding_approval: true,
    authorized_to_spend: false,
    job_id: null,
  } as const;
}
