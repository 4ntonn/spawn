import { z } from "zod";
import { context, role } from "./roomSchemas";
import { modelRecommendationSchema } from "../features/models/modelCatalogue";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
// Default-ignorable format characters (U+200B, U+2060, U+FEFF, joiners on
// their own, variation selectors) and the blank fillers outside that
// property (U+2800, U+115F/U+1160/U+3164/U+FFA0) survive trim(), so text
// made only of them passes a trim-based blank check while displaying as
// nothing. Strip them from a validation copy only, so joiners inside
// visible text keep working. Same rule affiliateExecutionSchemas and
// memeLookSchemas apply.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115f\u1160\u3164\uffa0\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: string) =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const characterAmount = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const POSITIVE_AMOUNT_PATTERN = /^[1-9][0-9]{0,17}$/;
const positiveAmount = z.string().regex(POSITIVE_AMOUNT_PATTERN);
const openRouterModel = z
  .string()
  .max(160)
  .regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/);
const mediaRatio = z
  .string()
  .max(32)
  .regex(
    /^(?:auto|[1-9][0-9]?(?:\.[0-9]{1,2})?:[1-9][0-9]?(?:\.[0-9]{1,2})?)$/,
  );
const mediaResolution = z
  .string()
  .max(16)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.]*$/);
const reviewedImageModels = [
  "recraft/recraft-v4.1-flash",
  "recraft/recraft-v4",
  "recraft/recraft-v4.1-pro",
] as const;
const reviewedImageRatios = ["1:1", "9:16", "16:9", "4:3", "3:4", "auto"];
const isReviewedImage = (model: string) =>
  reviewedImageModels.some((reviewed) => reviewed === model);
const imagePin = z
  .object({
    artifact_id: id,
    owner_id: id,
    project_id: id,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
  })
  .strict();
const assetPin = imagePin.extend({
  mime_type: z.enum(["image/png", "image/jpeg", "image/webp", "video/mp4"]),
});
const imageSettings = z
  .object({
    kind: z.literal("image"),
    model: z.union([
      openRouterModel,
      z.enum(["gpt_image_2_5_flare", "gpt_image_2_5_sunburst"]),
    ]),
    aspect_ratio: mediaRatio,
    resolution: mediaResolution.optional(),
    quality: z.enum(["auto", "low", "medium", "high", "xhigh", "max"]),
  })
  .strict();
const videoSettings = z
  .object({
    kind: z.literal("video"),
    model: z.union([openRouterModel, z.literal("gen4.5")]),
    duration: z.number().int().min(1).max(120),
    resolution: mediaResolution,
    aspect_ratio: mediaRatio,
    generate_audio: z.boolean(),
  })
  .strict();
const enforceModelKind = (
  r: { kind: "image" | "video"; model: string },
  c: z.RefinementCtx,
) => {
  if (
    r.model === "openai/gpt-6.1-sol" ||
    (r.kind === "image" &&
      ["bytedance/seedance-2.5", "runway/gen-4.5", "gen4.5"].includes(
        r.model,
      )) ||
    (r.kind === "video" &&
      [
        "openai/gpt-image-2.5-sunburst",
        "openai/gpt-image-2.5-flare",
        "gpt_image_2_5_sunburst",
        "gpt_image_2_5_flare",
      ].includes(r.model))
  )
    c.addIssue({
      code: "custom",
      message: "Model does not support this media kind",
    });
};
export const characterSettings = z
  .discriminatedUnion("kind", [imageSettings, videoSettings])
  .superRefine((r, c) => {
    enforceModelKind(r, c);
    if (
      isReviewedImage(r.model) &&
      (r.kind !== "image" ||
        r.quality !== "auto" ||
        r.resolution !== undefined ||
        !reviewedImageRatios.includes(r.aspect_ratio))
    )
      c.addIssue({
        code: "custom",
        message: "Prompt-only Recraft image settings required",
      });
    if (
      r.kind === "image" &&
      !r.model.includes("/") &&
      !["1:1", "9:16", "16:9"].includes(r.aspect_ratio)
    )
      c.addIssue({ code: "custom", message: "Unsupported image aspect ratio" });
    const native = !r.model.includes("/");
    if (
      native &&
      (r.aspect_ratio !== "9:16" ||
        (r.kind === "image"
          ? r.quality !== "low"
          : r.duration !== 2 || r.resolution !== "720p" || r.generate_audio))
    )
      c.addIssue({
        code: "custom",
        message: "Native Runway starter settings required",
      });
    if (
      r.model === "bytedance/seedance-2.5" &&
      r.kind === "video" &&
      r.duration < 4
    )
      c.addIssue({ code: "custom", message: "Seedance requires four seconds" });
    if (
      r.model === "runway/gen-4.5" &&
      r.kind === "video" &&
      (r.duration < 2 ||
        r.duration > 10 ||
        r.resolution !== "720p" ||
        !["16:9", "9:16"].includes(r.aspect_ratio) ||
        r.generate_audio)
    )
      c.addIssue({
        code: "custom",
        message: "Unsupported OpenRouter Gen-4.5 settings",
      });
  });
const imageReference = z
  .object({
    type: z.literal("image"),
    role: z.literal("identity"),
    artifact: imagePin,
  })
  .strict();
const characterPrompt = z
  .string()
  .min(1)
  .max(4000)
  .refine(hasVisibleText, "Prompt must not be blank");
// Retained reviews were accepted under the trim-only rule, so reading one
// back must not fail on a prompt that was valid when it was stored; only
// new creation applies the visible-text rule.
const retainedCharacterPrompt = z
  .string()
  .min(1)
  .max(4000)
  .refine((value) => value.trim().length > 0, "Prompt must not be blank");
const makeCharacterRequestBase = (
  prompt: typeof characterPrompt | typeof retainedCharacterPrompt,
) =>
  z.discriminatedUnion("kind", [
  imageSettings.extend({
    prompt,
    input_references: z
      .array(imageReference)
      .max(4)
      .refine(
        (refs) =>
          new Set(refs.map((ref) => ref.artifact.artifact_id)).size ===
          refs.length,
        { message: "Duplicate input reference artifact" },
      )
      .optional(),
  }),
  videoSettings
    .extend({
      prompt,
      input_references: z
        .array(
          z.discriminatedUnion("type", [
            z
              .object({
                type: z.literal("image"),
                role: z.enum(["identity", "style"]),
                artifact: imagePin,
              })
              .strict(),
            z
              .object({
                type: z.literal("video"),
                role: z.literal("motion"),
                artifact: assetPin.refine(
                  (pin) => pin.mime_type === "video/mp4",
                ),
              })
              .strict(),
          ]),
        )
        .min(1)
        .max(6)
        .optional(),
      frame_images: z
        .array(
          z
            .object({
              frame_type: z.enum(["first_frame", "last_frame"]),
              artifact: imagePin,
            })
            .strict(),
        )
        .min(1)
        .max(2)
        .optional(),
    })
    .superRefine((value, issue) => {
      if (value.frame_images && value.input_references)
        issue.addIssue({
          code: "custom",
          message: "Choose references or keyframes",
        });
      if (
        value.input_references &&
        new Set(
          value.input_references.map(
            (ref) => `${ref.type}:${ref.role}:${ref.artifact.artifact_id}`,
          ),
        ).size !== value.input_references.length
      )
        issue.addIssue({
          code: "custom",
          path: ["input_references"],
          message: "Duplicate input reference artifact",
        });
      if (
        value.frame_images &&
        new Set(value.frame_images.map((frame) => frame.frame_type)).size !==
          value.frame_images.length
      )
        issue.addIssue({ code: "custom", message: "Duplicate keyframe role" });
      // The same artifact may legitimately repeat (identity + style, or
      // first + last frame), but every pin naming that artifact_id must
      // describe the same artifact: a different owner, project, hash or
      // mime type is a contradictory pin, not a second reference.
      // One shared map across both lists: the invariant is per request,
      // so a pin in frame_images must also agree with any pin for the
      // same artifact_id in input_references (and vice versa).
      const pins = new Map<string, string>();
      const checkPins = (
        artifacts: readonly {
          artifact_id: string;
          owner_id: string;
          project_id: string;
          sha256: string;
          mime_type: string;
        }[],
        path: string,
      ) => {
        for (const artifact of artifacts) {
          const pin = [
            artifact.owner_id,
            artifact.project_id,
            artifact.sha256,
            artifact.mime_type,
          ].join("\0");
          const seen = pins.get(artifact.artifact_id);
          if (seen !== undefined && seen !== pin)
            issue.addIssue({
              code: "custom",
              path: [path],
              message: "Conflicting pins for the same artifact_id",
            });
          pins.set(artifact.artifact_id, pin);
        }
      };
      if (value.input_references)
        checkPins(
          value.input_references.map((ref) => ref.artifact),
          "input_references",
        );
      if (value.frame_images)
        checkPins(
          value.frame_images.map((frame) => frame.artifact),
          "frame_images",
        );
    }),
  ]);
const characterRequestBase = makeCharacterRequestBase(characterPrompt);
const retainedCharacterRequestBase =
  makeCharacterRequestBase(retainedCharacterPrompt);
const nativeRequestRefinement = (
  r: z.infer<typeof characterRequestBase>,
  c: z.RefinementCtx,
) => {
  enforceModelKind(r, c);
  if (
    isReviewedImage(r.model) &&
    (r.kind !== "image" ||
      r.quality !== "auto" ||
      r.resolution !== undefined ||
      !reviewedImageRatios.includes(r.aspect_ratio) ||
      (r.input_references?.length ?? 0) !== 0)
  )
    c.addIssue({
      code: "custom",
      message: "Prompt-only Recraft image request required",
    });
  if (
    r.kind === "image" &&
    !r.model.includes("/") &&
    !["1:1", "9:16", "16:9"].includes(r.aspect_ratio)
  )
    c.addIssue({ code: "custom", message: "Unsupported image aspect ratio" });
  if (
    !r.model.includes("/") &&
    (r.prompt.length > 1000 ||
      !r.prompt.trim() ||
      r.aspect_ratio !== "9:16" ||
      (r.input_references?.length ?? 0) !== 0 ||
      (r.kind === "image"
        ? r.quality !== "low"
        : r.duration !== 2 ||
          r.resolution !== "720p" ||
          r.generate_audio ||
          (r.frame_images?.length ?? 0) !== 0))
  )
    c.addIssue({
      code: "custom",
      message: "Native Runway starter request required",
    });
  if (
    r.model === "bytedance/seedance-2.5" &&
    r.kind === "video" &&
    r.duration < 4
  )
    c.addIssue({ code: "custom", message: "Seedance requires four seconds" });
  if (
    r.model === "runway/gen-4.5" &&
    r.kind === "video" &&
    (r.duration < 2 ||
      r.duration > 10 ||
      r.resolution !== "720p" ||
      !["16:9", "9:16"].includes(r.aspect_ratio) ||
      r.generate_audio ||
      (r.input_references?.length ?? 0) !== 0 ||
      (r.frame_images !== undefined &&
        (r.frame_images.length !== 1 ||
          r.frame_images[0].frame_type !== "first_frame")))
  )
    c.addIssue({
      code: "custom",
      message: "Unsupported OpenRouter Gen-4.5 request",
    });
};
export const characterRequest = characterRequestBase.superRefine(
  nativeRequestRefinement,
);
const retainedCharacterRequest = retainedCharacterRequestBase.superRefine(
  nativeRequestRefinement,
);
const publicWorkTitle = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\r\n\u0000-\u001f]+$/)
  .refine(hasVisibleText, "Public work title must not be blank")
  .optional();
// Same grandfathering as the prompt: a retained title accepted under the
// trim-only rule stays readable; new creation stays strict.
const retainedPublicWorkTitle = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\r\n\u0000-\u001f]+$/)
  .optional();
const makeCharacterConsent = (
  title: typeof publicWorkTitle | typeof retainedPublicWorkTitle,
) =>
  z
  .object({
    mode: z.literal("live"),
    allow_media_calls: z.literal(true),
    max_budget_micro_usd: positiveAmount,
    max_generation_micro_usd: positiveAmount.optional(),
    allow_reference_disclosure: z.boolean(),
    allow_result_access: z.literal(true),
    public_work_title: title,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.max_generation_micro_usd !== undefined &&
      POSITIVE_AMOUNT_PATTERN.test(value.max_generation_micro_usd) &&
      POSITIVE_AMOUNT_PATTERN.test(value.max_budget_micro_usd) &&
      BigInt(value.max_generation_micro_usd) >
        BigInt(value.max_budget_micro_usd)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["max_generation_micro_usd"],
        message: "Per-generation cap must not exceed workflow budget",
      });
    }
  });
export const characterConsent = makeCharacterConsent(publicWorkTitle);
const retainedCharacterConsent = makeCharacterConsent(
  retainedPublicWorkTitle,
);
export const characterRecipe = z
  .object({
    recipe_id: id,
    reference_mode: z.enum(["prompt", "image", "video"]).optional(),
    request: characterSettings,
    max_references: z.number().int().min(0).max(6),
    reference_types: z
      .array(z.enum(["image", "video"]))
      .max(2)
      .refine((types) => new Set(types).size === types.length)
      .optional(),
    max_frame_images: z.number().int().min(0).max(2),
    upper_bound_micro_usd: positiveAmount.nullable(),
    available: z.boolean(),
    reason: z.string().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.available &&
      (value.upper_bound_micro_usd === null || value.reason !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: [value.reason !== null ? "reason" : "upper_bound_micro_usd"],
        message:
          "Available recipe must carry an upper bound and no reason",
      });
    }
    if (
      !value.available &&
      (value.reason === null || !hasVisibleText(value.reason))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Unavailable recipe must include a reason",
      });
    }
    // frame_images exist only on the video request shape, and an image
    // request carries at most 4 input references (video at most 6): a
    // recipe must not advertise inputs its request kind cannot take.
    if (value.request.kind === "image" && value.max_frame_images > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["max_frame_images"],
        message: "Image recipe must not advertise frame images",
      });
    }
    if (value.request.kind === "image" && value.max_references > 4) {
      ctx.addIssue({
        code: "custom",
        path: ["max_references"],
        message: "Image recipe must not promise more than 4 references",
      });
    }
    if (
      value.request.kind === "image" &&
      value.reference_types?.includes("video")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_types"],
        message: "Image recipe must not advertise video references",
      });
    }
    if (value.request.kind === "image" && value.reference_mode === "video") {
      ctx.addIssue({
        code: "custom",
        path: ["reference_mode"],
        message: "Image recipe must not use a video reference mode",
      });
    }
    // An empty reference_types list is the prompt-only spelling (with
    // max_references 0, above); beside a positive reference budget it
    // advertises references of no type, so refuse that pairing only.
    if (value.max_references > 0 && value.reference_types?.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_types"],
        message:
          "Recipe with a reference budget must name a reference type",
      });
    }
    if (value.max_references === 0 && (value.reference_types?.length ?? 0) > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_types"],
        message:
          "Recipe with zero max_references must not advertise reference types",
      });
    }
    if (
      value.max_references === 0 &&
      (value.reference_mode === "image" || value.reference_mode === "video")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_mode"],
        message:
          "Recipe with zero max_references must not use a non-prompt reference mode",
      });
    }
    // Mirror of the zero-max_references rule above: a prompt-only recipe
    // takes no references, so it must not advertise a reference budget
    // (or, with it, reference types) either.
    if (value.reference_mode === "prompt" && value.max_references > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["max_references"],
        message: "Prompt-only recipe must not advertise references",
      });
    }
    // Keyframes are reference images too: a prompt-only recipe (or one
    // allowing zero references) that still advertises frame images
    // promises an input its mode says it does not take.
    if (
      value.max_frame_images > 0 &&
      (value.reference_mode === "prompt" || value.max_references === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["max_frame_images"],
        message:
          "Prompt-only recipe must not advertise frame images",
      });
    }
    if (
      (value.reference_mode === "image" || value.reference_mode === "video") &&
      value.reference_types !== undefined &&
      !value.reference_types.includes(value.reference_mode)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_types"],
        message:
          "Recipe reference_types must include its reference_mode when specified",
      });
    }
    // The request refinement is prompt-only for reviewed Recraft image
    // models and native (no-slash) starter models, and allows
    // runway/gen-4.5 at most one first_frame keyframe with no
    // input_references: a recipe for one of those models must not
    // advertise a reference budget its request cannot take. (With
    // max_references at zero, the guards above already refuse a
    // non-prompt mode, reference types and frame images.)
    const promptOnlyModel =
      isReviewedImage(value.request.model) ||
      !value.request.model.includes("/");
    if (promptOnlyModel && value.max_references > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["max_references"],
        message: "Prompt-only model recipe must not advertise references",
      });
    }
    // That one Gen-4.5 reference is a first-frame image, so a video
    // reference mode/type would advertise a motion-video input the
    // request rejects even when both counts stay within budget.
    if (
      value.request.model === "runway/gen-4.5" &&
      value.reference_mode === "video"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_mode"],
        message:
          "Runway Gen-4.5 recipe must not use a video reference mode",
      });
    }
    if (
      value.request.model === "runway/gen-4.5" &&
      value.reference_types?.includes("video")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reference_types"],
        message:
          "Runway Gen-4.5 recipe must not advertise video references",
      });
    }
    // The keyframe is the only reference Gen-4.5 can take
    // (input_references must be empty), so a reference budget larger
    // than the frame budget promises a reference no request can supply.
    if (
      value.request.model === "runway/gen-4.5" &&
      value.max_references > value.max_frame_images
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["max_references"],
        message:
          "Runway Gen-4.5 recipe reference budget must not exceed its frame image budget",
      });
    }
    if (
      value.request.model === "runway/gen-4.5" &&
      (value.max_references > 1 || value.max_frame_images > 1)
    ) {
      ctx.addIssue({
        code: "custom",
        path: [
          value.max_frame_images > 1 ? "max_frame_images" : "max_references",
        ],
        message:
          "Runway Gen-4.5 recipe must not advertise more than one keyframe reference",
      });
    }
  });
export const characterCapabilities = z
  .object({
    version: z.literal("character-room-capabilities-v1"),
    available: z.boolean(),
    reason: z.string().nullable(),
    reference_transport: z.enum([
      "private_inline_images",
      "private_https_leases",
      "private_inline_images_and_https_leases",
    ]),
    live_avatar_available: z.literal(false),
    recipes: z.array(characterRecipe),
    model_recommendations: z
      .object({
        image: modelRecommendationSchema.optional(),
        video: modelRecommendationSchema.optional(),
      })
      .strict()
      .optional(),
    uploads_available: z.boolean().optional(),
    shared_budgets_available: z.boolean().optional(),
    references: z.array(
      z
        .object({
          artifact_id: id,
          title: z.string().refine(hasVisibleText, "Text must contain visible characters"),
          pin: assetPin,
          origin: z.literal("uploaded").optional(),
        })
        .strict()
        .refine(
          (reference) => reference.artifact_id === reference.pin.artifact_id,
          "Reference artifact_id must match pin.artifact_id",
        ),
    ),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.recipes.map((recipe) => recipe.recipe_id)).size ===
      value.recipes.length,
  )
  .refine(
    (value) =>
      new Set(value.references.map((reference) => reference.artifact_id))
        .size === value.references.length,
  )
  .refine((value) => !value.available || value.reason === null, {
    path: ["reason"],
    message: "Available character capabilities must not include a reason",
  })
  .refine(
    (value) =>
      value.available ||
      (value.reason !== null && hasVisibleText(value.reason)),
    {
      path: ["reason"],
      message: "Unavailable character capabilities must include a reason",
    },
  );
export const characterWorkflow = z
  .object({
    workflow_id: id,
    room_id: id,
    revision,
    kind: z.enum(["image", "video"]),
    state: z.enum(["running", "succeeded", "failed", "cancelled"]),
    execution_mode: z.literal("live"),
    job_id: id.nullable(),
    stopped: z.boolean(),
    result_access_allowed: z.boolean(),
    created_at: z.string().refine(hasVisibleText, "Text must contain visible characters"),
    updated_at: z.string().refine(hasVisibleText, "Text must contain visible characters"),
  })
  .strict();
export const characterJob = z
  .object({
    job_id: id,
    revision,
    kind: z.enum(["image", "video"]),
    model: z.string().min(1).refine(hasVisibleText, "Model must contain visible characters"),
    state: z.enum([
      "reserved",
      "submitting",
      "outcome_unknown",
      "pending",
      "in_progress",
      "completed",
      "failed",
      "cancelled",
      "expired",
    ]),
    stopped: z.boolean(),
    reservation: z.enum(["held", "settled", "released"]),
    held_micro_usd: characterAmount,
    actual_micro_usd: characterAmount.nullable(),
    artifact_ids: z
      .array(id)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "Duplicate artifact_id in artifact_ids",
      ),
    error_code: z.string().nullable(),
    cancel_capability: z.literal("stop_future_steps_only"),
    bank_state: z.enum([
      "unacknowledged",
      "waiting_for_funds",
      "reserved",
      "claimed",
      "outcome_unknown",
      "settled",
      "released",
    ]),
  })
  .strict()
  // Settlement is the act of charging the actual amount against the hold:
  // a reservation (or its bank mirror) that already reads settled while
  // actual_micro_usd is still null states that funds moved without naming
  // the amount that moved, and no other field carries it. An unsettled
  // job may legitimately not know its actual amount yet.
  .refine(
    (value) =>
      (value.reservation !== "settled" && value.bank_state !== "settled") ||
      value.actual_micro_usd !== null,
    {
      path: ["actual_micro_usd"],
      message:
        "Settled character job reservation must carry actual_micro_usd",
    },
  )
  .refine(
    (value) =>
      !(
        (value.reservation === "settled" && value.bank_state === "released") ||
        (value.reservation === "released" && value.bank_state === "settled")
      ),
    {
      path: ["bank_state"],
      message:
        "character job reservation and bank_state must not settle opposite ways",
    },
  )
  // error_code names the failure, as on a workflow step: a completed
  // job carrying one reports two outcomes for one job, and a failed
  // job without a visible one names no failure at all. Other states
  // may still carry the last error they saw, so they stay unchanged.
  .superRefine((job, ctx) => {
    if (job.state === "completed" && job.error_code !== null)
      ctx.addIssue({
        code: "custom",
        path: ["error_code"],
        message: "completed character jobs must not carry an error_code",
      });
    if (job.state === "completed" && job.artifact_ids.length === 0)
      ctx.addIssue({
        code: "custom",
        path: ["artifact_ids"],
        message:
          "completed character jobs must carry at least one artifact_id",
      });
    if (
      job.state === "failed" &&
      (job.error_code === null || !hasVisibleText(job.error_code))
    )
      ctx.addIssue({
        code: "custom",
        path: ["error_code"],
        message: "failed character jobs must include a visible error_code",
      });
  });
export const characterStatus = z
  .object({ workflow: characterWorkflow, job: characterJob.nullable() })
  .strict()
  .refine(
    (value) =>
      !value.job ||
      (value.workflow.job_id === value.job.job_id &&
        value.workflow.kind === value.job.kind),
  )
  .refine(
    (value) => {
      if (!value.job) return true;
      const workflowState = value.workflow.state;
      const jobState = value.job.state;
      const terminalJobFor: Record<string, string> = {
        succeeded: "completed",
        failed: "failed",
        cancelled: "cancelled",
      };
      if (
        workflowState in terminalJobFor &&
        (jobState === "completed" ||
          jobState === "failed" ||
          jobState === "cancelled") &&
        terminalJobFor[workflowState] !== jobState
      )
        return false;
      return !(
        jobState === "expired" &&
        (workflowState === "succeeded" || workflowState === "cancelled")
      );
    },
    {
      path: ["job", "state"],
      message: "character workflow and job must not end opposite ways",
    },
  );
export const characterReview = z
  .object({
    workflow: characterWorkflow,
    request: retainedCharacterRequest,
    consent: retainedCharacterConsent,
    room_revision: revision,
    role_snapshot: role.strict(),
    context_snapshot: z.array(context.strict()),
    input_artifact_ids: z.array(id).max(100),
  })
  .strict()
  .refine((value) => value.workflow.kind === value.request.kind)
  .refine(
    (value) =>
      new Set(value.context_snapshot.map((entry) => entry.context_id)).size ===
      value.context_snapshot.length,
    {
      path: ["context_snapshot"],
      message: "Duplicate context_id in context_snapshot",
    },
  )
  .refine(
    (value) =>
      new Set(value.input_artifact_ids).size ===
      value.input_artifact_ids.length,
  )
  .refine(
  (value) =>
    new Set(value.context_snapshot.map((entry) => entry.context_id))
    .size === value.context_snapshot.length,
    "Duplicate context_id in context_snapshot",
  );
export const characterCreate = z
  .object({
    expected_room_revision: revision,
    role_id: id,
    client_key: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    request: characterRequest,
    consent: characterConsent,
    shared_budget_id: id.optional(),
    context_ids: z.array(id).max(32),
    input_artifact_ids: z.array(id).max(100),
  })
  .strict()
  .refine((value) => new Set(value.context_ids).size === value.context_ids.length)
  .refine(
    (value) =>
      new Set(value.input_artifact_ids).size ===
      value.input_artifact_ids.length,
  )
  // Input references and keyframes are disclosed to the generation
  // provider to run the request, so a create that carries them needs
  // the reference-disclosure consent it records. A prompt-only create
  // (the existing fixture: disclosure false, no references) is fine,
  // and retained reviews are not re-judged by this write rule.
  .refine(
    (value) =>
      value.consent.allow_reference_disclosure ||
      ((value.request.input_references?.length ?? 0) === 0 &&
        (value.request.kind === "video"
          ? (value.request.frame_images?.length ?? 0) === 0
          : true)),
    {
      path: ["consent", "allow_reference_disclosure"],
      message:
        "Reference disclosure consent is required when the request carries references",
    },
  )
  // input_artifact_ids is the create's declared input list: every
  // artifact the request actually pins as a reference or keyframe is
  // an input, so a pin missing from the list would be disclosed to
  // the provider without being declared as one. Extra declared inputs
  // stay allowed, as before.
  .superRefine((value, ctx) => {
    const declared = new Set(value.input_artifact_ids);
    const pins = [
      ...(value.request.input_references ?? []),
      ...(value.request.kind === "video"
        ? (value.request.frame_images ?? [])
        : []),
    ];
    // The same artifact may be pinned more than once (first and last
    // frame, identity and style); one missing declaration is one issue,
    // not one identical issue per pin.
    const missing = new Set(
      pins
        .map((pin) => pin.artifact.artifact_id)
        .filter((artifactId) => !declared.has(artifactId)),
    );
    missing.forEach(() => {
      ctx.addIssue({
        code: "custom",
        path: ["input_artifact_ids"],
        message:
          "input_artifact_ids must include every reference artifact pinned in request",
      });
    });
  });
export const characterStop = z
  .object({
    expected_revision: revision,
    revoke_result_access: z.boolean().optional(),
  })
  .strict();

export type CharacterRecipe = z.infer<typeof characterRecipe>;
export type CharacterCapabilities = z.infer<typeof characterCapabilities>;
export type CharacterRequest = z.infer<typeof characterRequest>;
export type CharacterWorkflow = z.infer<typeof characterWorkflow>;
export type CharacterReview = z.infer<typeof characterReview>;
export type CharacterStatus = z.infer<typeof characterStatus>;
export type CharacterCreate = z.infer<typeof characterCreate>;
export type CharacterStop = z.infer<typeof characterStop>;

export const characterSharedBudget = z
  .object({
    budget_id: id,
    name: z.string().refine(hasVisibleText, "Text must contain visible characters"),
    room_ids: z.array(id),
    limit_micro_usd: positiveAmount,
  })
  .strict()
  .refine((value) => new Set(value.room_ids).size === value.room_ids.length);
export type CharacterSharedBudget = z.infer<typeof characterSharedBudget>;
