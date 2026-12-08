import { z } from "zod";
import { assert, hash } from "../common";
import {
  baseBullQuoteCommitment,
  bullOrderQuoteInput,
  selectBullOrderQuote,
  type BullFundedTerms,
} from "./bull-funded-order";
import {
  BULL_BASE_FEE_SIGNER,
  verifyBaseBullQuoteSteps,
} from "./bull-base-signed";
import { bullTermsHash } from "./bull-hire";

type Conversation = Parameters<typeof selectBullOrderQuote>[0];
const seconds = z.number().int().positive().safe();
const planner = z.object({
  chainId: z.literal(8453),
  agreement: z.string(),
  termsHash: z.string(),
  expiresAt: seconds,
  quoteExpiresAt: seconds,
  steps: z
    .array(
      z.object({
        name: z.string(),
        transaction: z.object({
          chainId: z.literal(8453),
          from: z.string(),
          to: z.string(),
          value: z.string(),
          data: z.string().max(8194),
        }),
      }),
    )
    .length(2),
});

/** Bull assigns an absolute expiry at quote time. Commit the work and limits first. */
export function prepareBaseBullOrderQuote(
  conversation: Conversation,
  input: z.infer<typeof bullOrderQuoteInput>,
) {
  const parsedInput = bullOrderQuoteInput.safeParse(input);
  assert(parsedInput.success, "INVALID_EXTERNAL_REQUEST", 422);
  const { selected, request } = selectBullOrderQuote(
    conversation,
    parsedInput.data,
  );
  return { ...request, terms: baseBullQuoteCommitment(selected) };
}

/** Only these complete returned terms are eligible for the two owners' exact approvals. */
export function acceptBaseBullOrderQuote(
  conversation: Conversation,
  input: z.infer<typeof bullOrderQuoteInput>,
  raw: unknown,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  assert(
    Number.isSafeInteger(nowSeconds) && nowSeconds > 0,
    "INVALID_EXTERNAL_REQUEST",
    422,
  );
  const parsedInput = bullOrderQuoteInput.safeParse(input);
  assert(parsedInput.success, "INVALID_EXTERNAL_REQUEST", 422);
  const { selected } = selectBullOrderQuote(conversation, parsedInput.data);
  const quote_commitment = baseBullQuoteCommitment(selected);
  const terms_hash = bullTermsHash("base", quote_commitment);
  const parsedPlanner = planner.safeParse(raw);
  assert(parsedPlanner.success, "BULL_BASE_SIGNING_MISMATCH", 409);
  const response = parsedPlanner.data;
  assert(
    response.agreement.toLowerCase() === selected.contract &&
      response.termsHash.toLowerCase() === terms_hash &&
      Math.abs(
        response.expiresAt - nowSeconds - parsedInput.data.expiry_hours * 3600,
      ) <= 60,
    "BULL_BASE_SIGNING_MISMATCH",
    409,
  );
  const candidate = {
    ...selected,
    quote_commitment,
    expires_at_seconds: response.expiresAt,
  };
  const fee_quote = verifyBaseBullQuoteSteps(
    { ...candidate, terms_hash },
    response.steps,
    BULL_BASE_FEE_SIGNER,
    nowSeconds,
  );
  assert(
    fee_quote.expires_at_seconds === response.quoteExpiresAt,
    "BULL_BASE_SIGNING_MISMATCH",
    409,
  );
  const complete = { ...candidate, fee_quote };
  return {
    ...complete,
    commitment: hash(complete),
    terms_hash,
  } satisfies BullFundedTerms;
}
