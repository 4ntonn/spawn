import { z } from "zod";
import { hasVisibleLabel } from "./visibleText";

export const memeProduct = z.enum([
  "meme_pack",
  "pfp_set",
  "sticker_set",
  "short_video",
]);
export type MemeProduct = z.infer<typeof memeProduct>;

// Chars that render as nothing but are not whitespace, so trim() does not
// strip them: Default_Ignorable_Code_Point covers the Hangul fillers
// (U+115F/U+1160/U+3164/U+FFA0) and the joiners (U+200C/U+200D); U+2800
// (Braille blank) is not in that property and is listed explicitly.
// \p{White_Space} is also stripped in this validation-only check because
// JavaScript trim() does not remove U+0085 (NEXT LINE): a look named only
// U+2800 + U+0085 otherwise survived both the strict guard and the
// retained-room normalizer below (same hole the DasRasyo review on #1157
// found in the affiliate creative guard).
// U+11FF is NOT stripped: it is HANGUL JONGSEONG SSANGNIEUN, a real
// trailing consonant that renders visibly in isolation (see the dd12m54
// review on #1153).
const visibleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      // Nonspacing/enclosing combining marks (Mn/Me) with no base
      // character render as nothing of their own, are not
      // Default_Ignorable, and survive trim(), so a name, prompt or alt
      // of only lone marks (e.g. U+0301, U+20D0) passed the
      // blank-rendering guard alone. Strip them from the validation copy
      // only: marks on a visible base (cafe\u0301) still parse and are
      // stored unchanged, and spacing marks (Mc) are not stripped.
      hasVisibleLabel,
      "Must contain visible text",
    );

// A look name and its sample alt are single-line display labels. The
// blank-rendering check above only refuses a label made *only* of invisible
// characters; embedded ones still parse, so a bidi override can make the
// catalogue listing render in a different order than the stored text, a
// control or line separator can fake a second line, and a lone surrogate
// has no UTF-8 encoding to survive an encoding boundary. Refuse format and
// control characters in labels, except U+200C/U+200D, which are ordinary
// Persian/Arabic script shaping, not direction overrides. Same rule as the
// knowledge-release label guard. The generation prompt keeps visibleText:
// it is catalogue-hash input, not a display label.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const FORBIDDEN_LABEL_CHARS = /(?![\u200C\u200D])[\p{Cf}\p{Cc}\u2028\u2029]/u;
const labelText = (max: number) =>
  visibleText(max).refine(
    (v) => !LONE_SURROGATE.test(v) && !FORBIDDEN_LABEL_CHARS.test(v),
    "Must not contain bidi, format or control characters",
  );

const lookId = z.string().regex(/^[a-z][a-z0-9_-]{1,47}$(?![\s\S])/);
export const memeLook = z
  .object({
    look_id: lookId,
    name: labelText(32),
    prompt: visibleText(600),
    products: z
      .array(memeProduct)
      .min(1)
      .max(4)
      .refine((products) => new Set(products).size === products.length),
    sample: z
      .object({
        url: z
          .string()
          .max(180)
          .regex(
            /^\/meme-looks\/[a-zA-Z0-9_-]+\.(?:png|jpe?g|webp)$(?![\s\S])/,
          ),
        alt: labelText(160),
        provenance: z.enum(["curated", "generated", "owner_provided"]),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type MemeLook = z.infer<typeof memeLook>;

const memeLookCatalogueObject = z
  .object({
    schema: z.literal("spawn.meme-looks.v1"),
    looks: z.array(memeLook).min(1).max(12),
    default_look_ids: z.array(lookId).min(1).max(3),
  })
  .strict();

// Look names are display names, so two names that render the same are one
// name. Mirror the room-name key in backrooms/check.mjs: toLowerCase is
// not Unicode full case folding ("STRASSE" and "straße" lower to
// different strings, a word-final sigma lowers to ς while Σ lowers to
// σ, and the Latin ligatures and long s do not lower at all), and a
// whitespace run renders as one space in a listing. Compatibility
// spellings read as the same name too, so the key normalizes with NFKC:
// a fullwidth "Ｄｅｅｐ fried" and a circled "①" are "Deep fried" and
// "1". Fold exactly those equivalences so "Deep  fried", "Deep\tfried"
// and "Deep fried" cannot sit in one catalogue as three looks.
const lookNameKey = (name: string): string =>
  name
    // Narrow the fold so different quantities stay different entries:
    // a vulgar fraction directly after a digit is a mixed number
    // (1\u00BD is one and a half, not 11/2), so mark the whole-number
    // boundary NFKC would erase, and a superscript or subscript is not
    // its baseline character (x\u00B2 is not x\u2082 or x2), so mark
    // its position. The private-use marks are stripped from the input
    // first so literal text cannot forge them; a standalone fraction
    // still folds to 1/2. The whole digit may itself be a spelling
    // that folds to the plain digit (circled, keycap, enclosed,
    // mathematical), so the boundary check covers those too.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC")
    .toLowerCase()
    // Whitespace controls separate words, so they become a space before
    // the strip below: stripping them first would key "Deep\tfried" as
    // "deepfried" instead of "deep fried".
    .replace(/[\t\n\v\f\r\u0085]/gu, " ")
    // Remaining control characters render as nothing (or as a
    // replacement glyph) inside a label, so they are stripped like the
    // invisible format characters. The interlinear annotation anchors
    // U+FFF9-U+FFFB and the Egyptian format controls U+13430-U+1343F are
    // not Default_Ignorable, so they are listed explicitly, matching the
    // ranges BLANK_RENDERING above strips; the trim at the end (after stripping
    // and collapsing) folds boundary padding such as "Deep fried \u200b"
    // and "\u200b Deep fried" onto "deep fried".
    .replace(
      /[\p{Default_Ignorable_Code_Point}\u2800\u0000-\u001f\u007f-\u009f\uFFF9-\uFFFB\u{13430}-\u{1343F}\u20e3]/gu,
      "",
    )
    .replaceAll("ß", "ss")
    .replaceAll("ς", "σ")
    .replaceAll("ſ", "s")
    .replaceAll("ﬀ", "ff")
    .replaceAll("ﬁ", "fi")
    .replaceAll("ﬂ", "fl")
    .replaceAll("ﬃ", "ffi")
    .replaceAll("ﬄ", "ffl")
    .replaceAll("ﬅ", "st")
    .replaceAll("ﬆ", "st")
    .normalize("NFKC")
    // NFKC expands a vulgar fraction such as ½ to 1 + U+2044 + 2; the
    // fraction slash reads as the plain slash in "1/2".
    .replace(/[\u2044\u2215]/gu, "/")
    .replace(/\s+/gu, " ")
    .trim();

// Creation refuses duplicate display names; the retained read variant
// below keeps only the id/default checks, so a stored room whose looks
// share a name (or whose legacy blank names both normalize to the same
// fallback) stays readable instead of being stranded by a write rule.
const refineMemeLookCatalogue =
  (uniqueNames: boolean) =>
  (
    catalogue: {
      looks: { look_id: string; name: string }[];
      default_look_ids: string[];
    },
    context: z.RefinementCtx,
  ) => {
    const ids = new Set(catalogue.looks.map((look) => look.look_id));
    if (ids.size !== catalogue.looks.length) {
      context.addIssue({
        code: "custom",
        path: ["looks"],
        message: "Look IDs must be unique.",
      });
    }
    if (uniqueNames) {
      const names = new Set(catalogue.looks.map((look) => lookNameKey(look.name)));
      if (names.size !== catalogue.looks.length) {
        context.addIssue({
          code: "custom",
          path: ["looks"],
          message: "Look names must be unique.",
        });
      }
    }
    if (
      new Set(catalogue.default_look_ids).size !==
        catalogue.default_look_ids.length ||
      catalogue.default_look_ids.some((id) => !ids.has(id))
    ) {
      context.addIssue({
        code: "custom",
        path: ["default_look_ids"],
        message: "Choose one to three distinct catalogue looks.",
      });
    }
  };

export const memeLookCatalogue = memeLookCatalogueObject.superRefine(
  refineMemeLookCatalogue(true),
);
export type MemeLookCatalogue = z.infer<typeof memeLookCatalogue>;

const LEGACY_BLANK_LABEL = "Untitled look";

const rendersBlank = (value: unknown): boolean =>
  typeof value === "string" &&
  !hasVisibleLabel(value);

// A room saved before the visible-text guard (#1154) could carry a look
// whose name or sample alt renders as nothing: the base schema only
// required trim().min(1), so both parsed. Rejecting the whole room on read
// would strand it, so the room-read parser normalizes those legacy labels
// to a visible fallback before validation. The same applies to a label
// carrying the bidi/format/control or lone-surrogate characters the label
// guard now refuses: strip them (whitespace controls become a space, so
// "Deep\tfried" stays two words) and fall back when nothing visible
// remains. A label without those characters is returned untouched, so
// healthy retained rooms keep their exact bytes. New writes still go
// through the strict `memeLook` / `memeLookCatalogue` schemas and are
// rejected (see meme-look-schemas-guards.test.ts). The normalizer never
// throws: anything it does not recognize is passed through for validation
// to reject.
const cleanLegacyLabel = (value: unknown): unknown => {
  if (
    typeof value !== "string" ||
    (!LONE_SURROGATE.test(value) && !FORBIDDEN_LABEL_CHARS.test(value))
  )
    return value;
  return value
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]/gu, " ")
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
      "",
    )
    .replace(/(?![\u200C\u200D])[\p{Cf}\p{Cc}]/gu, "")
    .replace(/ {2,}/gu, " ")
    .trim();
};
const normalizeLegacyLabel = (
  value: unknown,
  max: number,
  fallback: unknown,
): unknown => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) return value;
  const cleaned = cleanLegacyLabel(value);
  return rendersBlank(cleaned) ? fallback : cleaned;
};

const normalizeLegacyLookLabels = (look: unknown): unknown => {
  if (typeof look !== "object" || look === null || Array.isArray(look))
    return look;
  const out = { ...(look as Record<string, unknown>) };
  const name = normalizeLegacyLabel(out.name, 32, LEGACY_BLANK_LABEL);
  out.name = name;
  if (
    typeof out.sample === "object" &&
    out.sample !== null &&
    !Array.isArray(out.sample)
  ) {
    const sample = { ...(out.sample as Record<string, unknown>) };
    sample.alt = normalizeLegacyLabel(sample.alt, 160, name);
    out.sample = sample;
  }
  return out;
};

const normalizeLegacyCatalogueLabels = (catalogue: unknown): unknown => {
  if (
    typeof catalogue !== "object" ||
    catalogue === null ||
    Array.isArray(catalogue)
  )
    return catalogue;
  const out = { ...(catalogue as Record<string, unknown>) };
  if (Array.isArray(out.looks)) {
    out.looks = out.looks.map(normalizeLegacyLookLabels);
  }
  return out;
};

// Read variant of the catalogue for the shared room-read parser: retained
// rooms keep decoding, with legacy blank-only labels normalized to a
// visible fallback. Prompts retain the previous grammar because their text
// is generation and catalogue-hash input. Writes keep the strict schema.
// Name uniqueness is not enforced on read.
export const retainedMemeLookCatalogue = z.preprocess(
  normalizeLegacyCatalogueLabels,
  memeLookCatalogueObject
    .safeExtend({
      looks: z
        .array(memeLook.extend({ prompt: z.string().trim().min(1).max(600) }))
        .min(1)
        .max(12),
    })
    .superRefine(refineMemeLookCatalogue(false)),
);

const defaults: MemeLookCatalogue = {
  schema: "spawn.meme-looks.v1",
  default_look_ids: ["reaction_meme"],
  looks: [
    {
      look_id: "reaction_meme",
      name: "Reaction meme",
      products: ["meme_pack", "sticker_set", "short_video"],
      prompt:
        "Preserve the subject's recognizable features and expressive face. Compose a clear reaction image with room for an editable caption. Do not render text in the image.",
      sample: null,
    },
    {
      look_id: "deep_fried",
      name: "Deep-fried",
      products: ["meme_pack", "pfp_set", "short_video"],
      prompt:
        "Preserve the recognizable subject. Use deliberately exaggerated contrast, vivid colors and absurd meme energy. Keep the subject readable. Do not render text in the image.",
      sample: null,
    },
    {
      look_id: "wholesome",
      name: "Wholesome",
      products: ["meme_pack", "pfp_set", "sticker_set", "short_video"],
      prompt:
        "Preserve the recognizable subject in a warm, playful scene with soft light and a friendly expression. Keep the composition simple. Do not render text in the image.",
      sample: null,
    },
    {
      look_id: "pixel_pfp",
      name: "Pixel PFP",
      products: ["pfp_set", "sticker_set"],
      prompt:
        "Turn the reference subject into a recognizable pixel-art portrait with crisp pixel edges, a limited palette and a simple background. Center the face for a circular avatar crop. No text.",
      sample: null,
    },
    {
      look_id: "toy_3d",
      name: "3D toy",
      products: ["pfp_set", "sticker_set", "meme_pack", "short_video"],
      prompt:
        "Render the reference subject as a small collectible 3D toy. Preserve distinctive markings and facial proportions, with tactile material and simple studio lighting. No text.",
      sample: null,
    },
    {
      look_id: "anime",
      name: "Anime",
      products: ["pfp_set", "sticker_set", "meme_pack", "short_video"],
      prompt:
        "Reimagine the recognizable reference subject with expressive anime linework, cel shading and a clean background. Preserve distinctive colors and markings. No text.",
      sample: null,
    },
    {
      look_id: "corporate_cat",
      name: "Corporate cat",
      products: ["meme_pack", "pfp_set", "short_video"],
      prompt:
        "Place the recognizable reference subject in a gently absurd corporate setting with polished office lighting and deadpan expression. Preserve distinctive markings. No text.",
      sample: null,
    },
  ],
};

export function resolveMemeLookCatalogue(config: unknown): MemeLookCatalogue {
  const input = z
    .object({
      kind: z.literal("video"),
      meme_looks: retainedMemeLookCatalogue.optional(),
    })
    .parse(config);
  return retainedMemeLookCatalogue.parse(input.meme_looks ?? defaults);
}
