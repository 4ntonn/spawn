import { z } from "zod";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const externalId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,17})$/;
const COMMITTED_AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,20})$/;
const amount = z.string().regex(AMOUNT_PATTERN);
// Chars that render as nothing but are not whitespace, so trim() does not
// strip them: Default_Ignorable_Code_Point covers the Hangul fillers
// (U+115F/U+1160/U+3164/U+FFA0) and the joiners (U+200C/U+200D); U+2800
// (Braille blank) is not in that property and is listed explicitly.
// \p{White_Space} is also stripped in this validation-only check because
// JavaScript trim() does not remove U+0085 (NEXT LINE): a disclosure of
// only U+2800 + U+0085 otherwise survived the guard (DasRasyo review #1157).
// \p{Cc} is stripped too: a control-only disclosure (e.g. U+0007) renders
// as nothing and trim() does not remove it.
// U+11FF is NOT stripped: it is HANGUL JONGSEONG SSANGNIEUN, a real
// trailing consonant that renders visibly in isolation (see the dd12m54
// review on #1153).
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (v) => v.replace(BLANK_RENDERING, "").trim().length > 0,
      "Must contain visible text",
    );

export const affiliateCreativeCommand = z
  .object({
    campaign_revision: revision,
    campaign_definition_hash: digest,
    expected_room_revision: revision,
    creative: z
      .object({
        name: text(100),
        hook: text(300),
        visual_direction: text(1200),
        call_to_action: text(240),
        claim_ids: z
          .array(id)
          .min(1)
          .max(6)
          .refine((claims) => new Set(claims).size === claims.length),
        reference_pattern: z
          .object({ reference_id: externalId, summary: text(400) })
          .strict()
          .nullable(),
      })
      .strict(),
    generation: z
      .object({
        recipe_id: externalId,
        role_id: externalId,
        reference_artifact_id: externalId.nullable(),
      })
      .strict(),
    disclosure: text(240),
    audio: z.enum(["source", "muted"]),
  })
  .strict();
export type AffiliateCreativeCommand = z.infer<typeof affiliateCreativeCommand>;
export const affiliateCreatorContext = z
  .object({
    campaign_id: id,
    campaign_revision: revision,
    campaign_definition_hash: digest,
    preparation_hash: digest,
    authority: z.literal("owner_attested"),
    model_access: z.literal("existing_spawn_openrouter"),
    max_media_micro_usd: amount,
  })
  .strict();
export type AffiliateCreatorContext = z.infer<typeof affiliateCreatorContext>;
export const affiliateUsage = z
  .object({
    campaign_id: id,
    accounting: z.literal("conservative_quote_commitments"),
    max_media_micro_usd: amount,
    committed_micro_usd: z.string().regex(COMMITTED_AMOUNT_PATTERN),
    remaining_micro_usd: amount,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      !AMOUNT_PATTERN.test(value.max_media_micro_usd) ||
      !COMMITTED_AMOUNT_PATTERN.test(value.committed_micro_usd) ||
      !AMOUNT_PATTERN.test(value.remaining_micro_usd)
    )
      return;
    const max = BigInt(value.max_media_micro_usd);
    const committed = BigInt(value.committed_micro_usd);
    const remaining = BigInt(value.remaining_micro_usd);
    const expectedRemaining = max > committed ? max - committed : 0n;
    if (remaining !== expectedRemaining) {
      ctx.addIssue({
        code: "custom",
        path: ["remaining_micro_usd"],
        message:
          "remaining_micro_usd must equal max(0, max_media_micro_usd - committed_micro_usd)",
      });
    }
  });
export type AffiliateUsage = z.infer<typeof affiliateUsage>;
export const affiliateCreativeRetire = z
  .object({ request_hash: digest })
  .strict();
export const affiliateCreativePending = z
  .object({
    version: z.literal(1),
    campaign_id: id,
    key: id,
    request_hash: digest,
  })
  .strict();
export type AffiliateCreativePending = z.infer<typeof affiliateCreativePending>;
export function affiliateCreativeFingerprint(
  room: string,
  campaign: string,
  input: AffiliateCreativeCommand,
): string {
  const parsedRoom = externalId.parse(room);
  const parsedCampaign = id.parse(campaign);
  const parsedInput = affiliateCreativeCommand.parse(input);
  return (
    "sha256:" +
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          JSON.stringify([parsedRoom, parsedCampaign, parsedInput]),
        ),
      ),
    )
  );
}

export function affiliateCreativeRetirementKey(
  original: AffiliateCreativePending,
): string {
  const parsed = affiliateCreativePending.parse(original);
  return (
    "retire_" +
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          JSON.stringify([parsed.campaign_id, parsed.key, parsed.request_hash]),
        ),
      ),
    )
  );
}
