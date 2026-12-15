/** Strict stock-instrument wire contracts. Parsing is never authorization or proof of live eligibility. */
import bs58 from "bs58";
import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
// An evidence ref, symbol or name of only blank rendering identifies
// nothing, and trim() alone lets it through (same set as trading contracts).
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
// The blank check alone lets spoofing characters through when they are
// embedded in visible text: "SPY\u202Ex" renders reordered, a control or
// newline corrupts the single-line listing these fields are shown in, and
// a lone surrogate (not blank-rendering, so it survives the strip even on
// its own) is written as U+FFFD by UTF-8 encoding, colliding distinct
// values. U+2028/U+2029 are Zl/Zp rather than Cc, but break the
// single-line listing exactly as a newline does, so they are refused too.
// Refuse them anywhere, like mods/check.mjs and spawn-token's
// validateText do for display text. ZWNJ/ZWJ shaping and bidi marks stay
// allowed inside visible text.
const SPOOFING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}
const visibleText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.replace(BLANK_RENDERING, "").trim().length > 0,
      "Must contain visible text",
    )
    .refine(
      (value) => !SPOOFING.test(value) && !hasLoneSurrogate(value),
      "Must not contain control, bidi or lone-surrogate characters",
    );
const reference = visibleText(256);
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const slot = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const canonicalKeyPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function isCanonicalNonzero32Bytes(value: string): boolean {
  if (!canonicalKeyPattern.test(value)) return false;
  try {
    const bytes = bs58.decode(value);
    return (
      bytes.length === 32 &&
      bytes.some((x) => x !== 0) &&
      bs58.encode(bytes) === value
    );
  } catch {
    return false;
  }
}
export const stockPublicKeySchema = z
  .string()
  .regex(canonicalKeyPattern)
  .refine(isCanonicalNonzero32Bytes, "Canonical nonzero Solana key required");
// A genesis hash is a 32-byte hash, so the bare base58 length pattern is not
// enough: it also admits the zero hash and strings decoding to 23 or 33
// bytes. Hold it to the same canonical form as a public key.
const genesisHash = z
  .string()
  .regex(canonicalKeyPattern)
  .refine(
    isCanonicalNonzero32Bytes,
    "Canonical nonzero genesis hash required",
  );
const digits = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const positiveDigits = digits.refine((value) => value !== "0");
const canonicalRawPattern = /^(0|[1-9][0-9]{0,19})$/;
export const stockRawAmountSchema = z
  .string()
  .regex(canonicalRawPattern)
  .refine(
    (value) =>
      canonicalRawPattern.test(value) &&
      BigInt(value) <= 18_446_744_073_709_551_615n,
    "Amount exceeds u64",
  );
export const stockDecimalsSchema = z.number().int().min(0).max(18);
export const exactRatioSchema = z
  .object({ numerator: digits, denominator: positiveDigits })
  .strict();
export const positiveRatioSchema = exactRatioSchema.refine(
  (value) => value.numerator !== "0",
);
export const decimalAmountSchema = z
  .object({ coefficient: digits, scale: stockDecimalsSchema })
  .strict();
export type ExactRatio = z.infer<typeof exactRatioSchema>;
export type DecimalAmount = z.infer<typeof decimalAmountSchema>;
export type StockAmountContext = { decimals: number; multiplier: ExactRatio };

export const stockInstrumentIdentitySchema = z
  .object({
    chain: z.enum(["solana:mainnet-beta", "solana:devnet"]),
    mint: stockPublicKeySchema,
    issuer_id: id,
    instrument_id: id,
  })
  .strict();
export type StockInstrumentIdentity = z.infer<
  typeof stockInstrumentIdentitySchema
>;

const multiplierPoint = z
  .object({ value: positiveRatioSchema, effective_from_ms: timestamp })
  .strict();
export const stockMultiplierScheduleSchema = z
  .object({
    active: multiplierPoint,
    pending: multiplierPoint.nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.pending === null ||
      value.pending.effective_from_ms > value.active.effective_from_ms,
    "Pending multiplier must follow the active multiplier",
  );
export type StockMultiplierSchedule = z.infer<
  typeof stockMultiplierScheduleSchema
>;

/** Official extension names, sorted in snapshots. This list is scoped to stock instruments only. */
export const STOCK_SUPPORTED_EXTENSIONS = [
  "ConfidentialTransferMint",
  "DefaultAccountState",
  "MetadataPointer",
  "PausableConfig",
  "PermanentDelegate",
  "ScaledUiAmountConfig",
  "TokenMetadata",
  "TransferHook",
] as const;
const extensionNames = new Set<string>(STOCK_SUPPORTED_EXTENSIONS);
const nullableKey = stockPublicKeySchema.nullable();
export const observedStockMintControlProfileSchema = z
  .object({
    extensions: z.array(z.string().min(1).max(64)).max(32),
    mint_authority: nullableKey,
    freeze_authority: nullableKey,
    metadata_pointer_authority: nullableKey,
    metadata_address: nullableKey,
    token_metadata_update_authority: nullableKey,
    permanent_delegate: nullableKey,
    scaled_ui_amount_authority: nullableKey,
    pausable_authority: nullableKey,
    transfer_hook_authority: nullableKey,
    transfer_hook_program: nullableKey,
    confidential_transfer_authority: nullableKey,
    confidential_transfer_auto_approve_new_accounts: z.boolean().nullable(),
    confidential_transfer_auditor_elgamal_pubkey: nullableKey,
    default_account_state: z.enum(["initialized", "frozen"]).nullable(),
  })
  .strict();
export type StockMintControlProfile = z.infer<
  typeof observedStockMintControlProfileSchema
>;

export function stockControlProfileProblem(
  profile: StockMintControlProfile,
): string | null {
  if (profile.extensions.some((name) => !extensionNames.has(name)))
    return "STOCK_EXTENSION_UNSUPPORTED";
  if (new Set(profile.extensions).size !== profile.extensions.length)
    return "STOCK_EXTENSION_DUPLICATE";
  if (profile.transfer_hook_program !== null)
    return "STOCK_TRANSFER_HOOK_UNSUPPORTED";
  if (profile.default_account_state === "frozen") return "STOCK_DEFAULT_FROZEN";
  const extensionFields = [
    ["MetadataPointer", ["metadata_pointer_authority", "metadata_address"]],
    ["TokenMetadata", ["token_metadata_update_authority"]],
    ["PermanentDelegate", ["permanent_delegate"]],
    ["ScaledUiAmountConfig", ["scaled_ui_amount_authority"]],
    ["PausableConfig", ["pausable_authority"]],
    ["TransferHook", ["transfer_hook_authority", "transfer_hook_program"]],
    [
      "ConfidentialTransferMint",
      [
        "confidential_transfer_authority",
        "confidential_transfer_auto_approve_new_accounts",
        "confidential_transfer_auditor_elgamal_pubkey",
      ],
    ],
    ["DefaultAccountState", ["default_account_state"]],
  ] as const;
  for (const [extension, fields] of extensionFields) {
    if (
      !profile.extensions.includes(extension) &&
      fields.some((field) => profile[field] !== null)
    )
      return "STOCK_EXTENSION_CONTROL_MISMATCH";
  }
  if (
    profile.extensions.includes("DefaultAccountState") &&
    profile.default_account_state !== "initialized"
  )
    return "STOCK_DEFAULT_STATE_UNAVAILABLE";
  if (
    profile.extensions.includes("ConfidentialTransferMint") &&
    profile.confidential_transfer_auto_approve_new_accounts === null
  )
    return "STOCK_CONFIDENTIAL_CONTROL_UNAVAILABLE";
  if (
    profile.extensions.includes("PermanentDelegate") &&
    profile.permanent_delegate === null
  )
    return "STOCK_PERMANENT_DELEGATE_UNAVAILABLE";
  return null;
}
export const stockMintControlProfileSchema =
  observedStockMintControlProfileSchema
    .refine(
      (value) => stockControlProfileProblem(value) === null,
      "Unsupported stock mint controls",
    )
    .refine(
      (value) =>
        value.extensions.every(
          (name, index) => index === 0 || value.extensions[index - 1] < name,
        ),
      "Extensions must be unique and sorted",
    );

const timing = { observed_at_ms: timestamp, expires_at_ms: timestamp };
const orderedTimes = (value: {
  observed_at_ms: number;
  expires_at_ms: number;
}) => value.expires_at_ms > value.observed_at_ms;
const multiplierMatchesObservation = (value: {
  multiplier: StockMultiplierSchedule;
  observed_at_ms: number;
}) =>
  value.multiplier.active.effective_from_ms <= value.observed_at_ms &&
  (value.multiplier.pending === null ||
    value.multiplier.pending.effective_from_ms > value.observed_at_ms);
const evidenceKind = z.enum(["rpc_finalized", "synthetic_fixture"]);
const chainObservation = {
  ...timing,
  observed_slot: slot,
  genesis_hash: genesisHash,
  evidence_kind: evidenceKind,
  evidence_ref: reference,
};

export const stockCandidateSchema = z
  .object({
    identity: stockInstrumentIdentitySchema,
    symbol: visibleText(16),
    name: visibleText(128),
    admission: z.literal("disabled"),
    reason: z.literal("CURRENT_EVIDENCE_REQUIRED"),
  })
  .strict();
export type StockCandidate = z.infer<typeof stockCandidateSchema>;

/** Provisioned by trusted server policy; never copied from a public request or provider catalogue. */
export const reviewedStockRegistryEntrySchema = z
  .object({
    status: z.literal("reviewed"),
    identity: stockInstrumentIdentitySchema,
    version: id,
    token_program: stockPublicKeySchema,
    decimals: stockDecimalsSchema,
    control_profile: stockMintControlProfileSchema,
    terms_version: id,
    genesis_hash: genesisHash,
    pump_program: stockPublicKeySchema,
    pump_global: stockPublicKeySchema,
    pump_quote_control: stockPublicKeySchema,
    max_issuer_age_ms: z.number().int().positive().max(86_400_000),
    max_chain_age_ms: z.number().int().positive().max(300_000),
    ...timing,
    evidence_ref: reference,
  })
  .strict()
  .refine(orderedTimes);
export const stockRegistryEntrySchema = z.union([
  z
    .object({
      status: z.literal("disabled"),
      identity: stockInstrumentIdentitySchema,
      reason: reference,
    })
    .strict(),
  reviewedStockRegistryEntrySchema,
]);
export type StockRegistryEntry = z.infer<typeof stockRegistryEntrySchema>;

export const stockIssuerEvidenceSchema = z
  .object({
    identity: stockInstrumentIdentitySchema,
    token_program: stockPublicKeySchema,
    decimals: stockDecimalsSchema,
    terms_version: id,
    deployment_status: z.enum(["active", "inactive", "unavailable"]),
    evidence_kind: z.enum(["provider_verified", "synthetic_fixture"]),
    ...timing,
    evidence_ref: reference,
  })
  .strict()
  .refine(orderedTimes);
export type StockIssuerEvidence = z.infer<typeof stockIssuerEvidenceSchema>;

/** Already decoded from a coherent finalized account batch by a trusted adapter. No RPC happens here. */
export const stockMintEvidenceSchema = z
  .object({
    identity: stockInstrumentIdentitySchema,
    token_program: stockPublicKeySchema,
    decimals: stockDecimalsSchema,
    control_profile: observedStockMintControlProfileSchema,
    multiplier: stockMultiplierScheduleSchema,
    initialized: z.boolean(),
    executable: z.boolean(),
    is_native: z.boolean(),
    transfers_paused: z.boolean(),
    commitment: z.literal("finalized"),
    ...chainObservation,
  })
  .strict()
  .refine(orderedTimes)
  .refine(
    multiplierMatchesObservation,
    "Multiplier schedule must match the observation time",
  );
export type StockMintEvidence = z.infer<typeof stockMintEvidenceSchema>;

/** QuoteControl is conditional on the admission source, in evidence and in
 * the snapshot admission alike: global admission has no quote control, and
 * quote-control admission names the admission account itself. */
function quoteControlMatchesSource(value: {
  source: "global" | "quote_control";
  admission_account: string;
  quote_control: string | null;
}): boolean {
  return value.source === "global"
    ? value.quote_control === null
    : value.quote_control === value.admission_account;
}

export const stockPumpEvidenceSchema = z
  .object({
    identity: stockInstrumentIdentitySchema,
    source: z.enum(["global", "quote_control"]),
    admission_account: stockPublicKeySchema,
    account_owner: stockPublicKeySchema,
    quote_control: nullableKey,
    initial_virtual_quote_reserves: stockRawAmountSchema.refine(
      (value) => value !== "0",
    ),
    admitted: z.boolean(),
    create_v2_enabled: z.boolean(),
    creator_fee_enabled: z.boolean(),
    commitment: z.literal("finalized"),
    ...chainObservation,
  })
  .strict()
  .refine(orderedTimes)
  .refine(
    quoteControlMatchesSource,
    "QuoteControl is conditional on the admission source",
  );
export type StockPumpEvidence = z.infer<typeof stockPumpEvidenceSchema>;

const pumpAdmissionSchema = z
  .object({
    source: z.enum(["global", "quote_control"]),
    admission_account: stockPublicKeySchema,
    quote_control: nullableKey,
    initial_virtual_quote_reserves: stockRawAmountSchema.refine(
      (value) => value !== "0",
    ),
    observed_slot: slot,
    evidence_ref: reference,
  })
  .strict()
  .refine(
    quoteControlMatchesSource,
    "QuoteControl is conditional on the admission source",
  );

const verifiedIdentityFields = {
  schema_version: z.literal(1),
  registry_version: id,
  identity: stockInstrumentIdentitySchema,
  symbol: visibleText(16),
  name: visibleText(128),
  token_program: stockPublicKeySchema,
  decimals: stockDecimalsSchema,
  control_profile: stockMintControlProfileSchema,
  multiplier: stockMultiplierScheduleSchema,
  transfers_paused: z.boolean(),
  terms_version: id,
  genesis_hash: genesisHash,
  evidence_kind: evidenceKind,
  observed_slot: slot,
  ...timing,
  issuer_evidence_ref: reference,
  registry_evidence_ref: reference,
};
export const verifiedStockIdentitySchema = z
  .object(verifiedIdentityFields)
  .strict()
  .refine(orderedTimes)
  .refine(
    multiplierMatchesObservation,
    "Multiplier schedule must match the observation time",
  );
export type VerifiedStockIdentity = z.infer<typeof verifiedStockIdentitySchema>;
export const stockInstrumentSnapshotSchema = z
  .object({
    ...verifiedIdentityFields,
    pump_admission: pumpAdmissionSchema,
  })
  .strict()
  .refine(orderedTimes)
  .refine(
    multiplierMatchesObservation,
    "Multiplier schedule must match the observation time",
  )
  .refine(
    (value) => value.pump_admission.observed_slot === value.observed_slot,
    "Mint and Pump admission must share a finalized slot",
  );
export type StockInstrumentSnapshot = z.infer<
  typeof stockInstrumentSnapshotSchema
>;

const instrumentEligibilityScopeBase = z
  .object({
    identity: stockInstrumentIdentitySchema,
    principal_id: id,
    beneficiary: nullableKey,
    action: z.enum([
      "issuance",
      "secondary_trading",
      "launch_pair",
      "fee_recipient",
    ]),
    provider_id: id,
    policy_version: id,
    terms_version: id,
    evidence_kind: z.enum(["provider_verified", "synthetic_fixture"]),
  })
  .strict();
export const instrumentEligibilityScopeSchema =
  instrumentEligibilityScopeBase.superRefine((value, ctx) => {
    // The beneficiary is the fee recipient being judged: a scope for
    // any other action naming one would scope the decision to a
    // party the action does not pay.
    if (value.action === "fee_recipient" && value.beneficiary === null)
      ctx.addIssue({
        code: "custom",
        path: ["beneficiary"],
        message: "Fee-recipient eligibility requires the exact beneficiary",
      });
    if (value.action !== "fee_recipient" && value.beneficiary !== null)
      ctx.addIssue({
        code: "custom",
        path: ["beneficiary"],
        message: "Beneficiary must be null for non-fee-recipient eligibility",
      });
  });
export type InstrumentEligibilityScope = z.infer<
  typeof instrumentEligibilityScopeSchema
>;
export const instrumentEligibilitySchema = instrumentEligibilityScopeBase
  .extend({
    schema_version: z.literal(1),
    decision: z.enum(["allowed", "denied", "unavailable"]),
    reason_code: id.nullable(),
    ...timing,
    evidence_ref: reference,
  })
  .strict()
  .refine(orderedTimes)
  .refine(
    (value) =>
      value.decision === "allowed"
        ? value.reason_code === null
        : value.reason_code !== null,
    "Eligibility decisions require an explicit reason",
  )
  .refine(
    (value) =>
      value.action === "fee_recipient"
        ? value.beneficiary !== null
        : value.beneficiary === null,
    "Beneficiary is required for fee-recipient eligibility and must be null otherwise",
  );
export type InstrumentEligibility = z.infer<typeof instrumentEligibilitySchema>;

const marketObservation = {
  ...timing,
  evidence_ref: reference,
};
export const stockMarketStateSchema = z
  .object({
    issuer_primary: z
      .object({
        ...marketObservation,
        state: z.enum(["open", "closed", "halted", "unavailable"]),
      })
      .strict()
      .refine(orderedTimes)
      .nullable(),
    secondary_venue: z
      .object({
        ...marketObservation,
        state: z.enum(["open", "closed", "no_route", "unavailable"]),
      })
      .strict()
      .refine(orderedTimes)
      .nullable(),
    underlying_exchange: z
      .object({
        ...marketObservation,
        state: z.enum(["open", "closed", "halted", "unavailable"]),
      })
      .strict()
      .refine(orderedTimes)
      .nullable(),
  })
  .strict();
export type StockMarketState = z.infer<typeof stockMarketStateSchema>;

export const stockUnderlyingReferencePriceSchema = z
  .object({
    kind: z.literal("underlying_reference"),
    identity: stockInstrumentIdentitySchema,
    currency: z.literal("USD"),
    // A reference price of exactly zero is not a price: the executable
    // quote below already requires a positive ratio, and a zero
    // underlying price would price every scaled unit at nothing.
    price: decimalAmountSchema.refine(
      (value) => value.coefficient !== "0",
      "Reference price must be positive",
    ),
    ...timing,
    evidence_ref: reference,
  })
  .strict()
  .refine(orderedTimes);
export const stockExecutableTokenPriceSchema = z
  .object({
    kind: z.literal("executable_token"),
    identity: stockInstrumentIdentitySchema,
    quote_asset_mint: stockPublicKeySchema,
    price_basis: z.literal("quote_base_units_per_scaled_unit"),
    price: positiveRatioSchema,
    side: z.enum(["buy", "sell"]),
    for_input_raw: stockRawAmountSchema.refine((value) => value !== "0"),
    minimum_output_raw: stockRawAmountSchema.refine((value) => value !== "0"),
    quote_id: id,
    ...timing,
    evidence_ref: reference,
  })
  .strict()
  .refine(orderedTimes)
  .refine(
    (value) => value.quote_asset_mint !== value.identity.mint,
    {
      path: ["quote_asset_mint"],
      message: "quote_asset_mint must differ from identity.mint",
    },
  );
export type UnderlyingReferencePrice = z.infer<
  typeof stockUnderlyingReferencePriceSchema
>;
export type ExecutableTokenPrice = z.infer<
  typeof stockExecutableTokenPriceSchema
>;
