import { z } from "zod";
import { assert, DomainError } from "../common";
import { parseCommissioningJson } from "../commissioning/raw-json";
import { workerOutboundInit } from "../worker-fetch";
import { BullProviderRateLimited } from "./bull-provider-rate";
import {
  bullHireChains,
  bullHireInput,
  bullTermsHash,
  type prepareBullHire,
} from "./bull-hire";
import { boundedBytes, isJsonMediaType } from "./request-body";

export const bullHireObservationInput = bullHireInput.extend({
  agreement_id: z.string().min(1).max(80),
});

type Plan = ReturnType<typeof prepareBullHire>;
const evmNames = {
  robinhood: "Robinhood Chain",
  base: "Base",
  arc: "Arc",
  elysium: "Elysium",
} as const;
const decimal = z.string().regex(/^(0|[1-9]\d{0,72})(\.\d{1,6})?$/);
const evmAddress = z.string().regex(/^0x[\da-fA-F]{40}$/);
const stateSchema = z.object({
  id: z.union([
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    z.string().regex(/^[1-9]\d{0,77}$/),
  ]),
  chain: z.string(),
  agreement: evmAddress,
  contract: evmAddress,
  payer: evmAddress,
  payee: evmAddress,
  asset: evmAddress,
  amount: decimal,
  termsHash: z.string().regex(/^0x[\da-fA-F]{64}$/),
  status: z.enum(["open", "released", "refunded"]),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  conditions: z
    .array(
      z.object({
        index: z.number().int(),
        type: z.string(),
        target: evmAddress,
        met: z.boolean(),
      }),
    )
    .max(8),
});

function toUnits(amount: string): string {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole + fraction.padEnd(6, "0")).toString();
}

// The ID comes from the caller and the state comes from Bull. Neither source
// establishes that this is the only funded agreement for these commercial terms.
export async function readBullHireObservation(
  plan: Plan,
  agreementId: string,
  read: typeof fetch = fetch,
) {
  const { request, micro } = plan;
  const pin = bullHireChains[request.chain];
  const termsHash = bullTermsHash(request.chain, request.terms);
  const base = {
    schema_version: "spawn.bull-hire-observation.v1",
    chain: request.chain,
    agreement_id: agreementId,
    agreement_contract: pin.agreement,
    expected_terms_hash: termsHash,
    reference_source: "caller_supplied",
    independent_finality_verified: false,
    authorized_to_spend: false,
    native_funding_verified: false,
    job_id: null,
  } as const;
  if (request.chain === "solana") {
    // Closed Solana accounts can disappear. The provider's live account response
    // has not been qualified for full identity and arbiter comparison here.
    assert(
      /^[1-9A-HJ-NP-Za-km-z]{32,44}(:\d{1,20})?$/.test(agreementId),
      "BULL_AGREEMENT_ID_INVALID",
      422,
    );
  } else {
    assert(
      /^[1-9]\d{0,77}$/.test(agreementId),
      "BULL_AGREEMENT_ID_INVALID",
      422,
    );
  }
  let raw: unknown;
  try {
    const response = await read(
      "https://www.bull.family/api/v1/agreements/" +
        encodeURIComponent(agreementId) +
        "?chain=" +
        request.chain,
      workerOutboundInit({
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      }),
    );
    if (!response.ok) {
      // Release the reply's connection; a 404 or refused body is never read.
      void response.body?.cancel().catch(() => {});
      if (response.status === 404)
        return { ...base, observation: "unavailable_at_provider" as const };
      throw new Error("Failed provider lookup");
    }
    // The body is decoded as UTF-8 JSON below, so a reply not declared
    // JSON (an HTML error page, a non-UTF-8 charset, a malformed or
    // repeated parameter) must refuse rather than be matched as the
    // agreement state, like the Circle and CIMD provider readers.
    if (!isJsonMediaType(response.headers.get("content-type"))) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Failed provider lookup");
    }
    const bytes = await boundedBytes(new Response(response.body), 128 * 1024);
    raw = parseCommissioningJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof BullProviderRateLimited)
      throw new DomainError("BULL_PROVIDER_RATE_LIMITED", 429, true, "Bull provider rate limited", {
        retryable: true, details: { retry_at_ms: error.retryAtMs },
      });
    throw new DomainError("BULL_HIRE_OBSERVATION_UNAVAILABLE", 502, true);
  }
  if (request.chain === "solana")
    return { ...base, observation: "insufficient_evidence" as const };
  const state = stateSchema.safeParse(raw);
  if (!state.success)
    return { ...base, observation: "insufficient_evidence" as const };
  const s = state.data,
    condition = s.conditions[0];
  if (
    String(s.id) !== agreementId ||
    s.chain !== evmNames[request.chain] ||
    s.contract.toLowerCase() !== pin.agreement ||
    s.agreement.toLowerCase() !== pin.agreement ||
    s.asset.toLowerCase() !== pin.token ||
    toUnits(s.amount) !== micro ||
    s.payer.toLowerCase() !== request.payer ||
    s.payee.toLowerCase() !== request.payee ||
    s.termsHash.toLowerCase() !== termsHash ||
    // The agreed expiry duration is part of the commitment the terms hash
    // binds, and the quote reader pins expiresAt to now + expiryHours
    // (60s tolerance). An agreement created at or before now honouring
    // that duration cannot expire later than now + expiryHours; a later
    // expiry is a different escrow term, not a terms match. An earlier
    // expiry stays a match: the agreement may have been created long
    // before this observation (including one already released).
    s.expiresAt > Math.floor(Date.now() / 1000) + request.expiryHours * 3600 + 60 ||
    s.conditions.length !== 1 ||
    !condition ||
    condition.index !== 0 ||
    condition.type !== "attest" ||
    condition.target.toLowerCase() !== request.arbiter
  ) {
    return { ...base, observation: "terms_mismatch" as const };
  }
  return {
    ...base,
    observation: "provider_terms_match" as const,
    provider_status: s.status,
    provider_arbiter_condition_met: condition.met,
    provider_expires_at_seconds: s.expiresAt,
  };
}
