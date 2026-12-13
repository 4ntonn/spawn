import { describe, expect, it } from "vitest";
import {
  characterCapabilities,
  characterConsent,
  characterCreate,
  characterJob,
  characterRecipe,
  characterRequest,
  characterReview,
  characterSettings,
  characterSharedBudget,
} from "../../src/api/characterMediaSchemas";

describe("characterSettings model-kind gate", () => {
  it.each([
    { kind: "image", model: "openai/gpt-6.1-sol", aspect_ratio: "1:1", quality: "auto" },
    { kind: "video", model: "openai/gpt-6.1-sol", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false },
    { kind: "image", model: "runway/gen-4.5", aspect_ratio: "16:9", quality: "auto" },
    { kind: "image", model: "bytedance/seedance-2.5", aspect_ratio: "16:9", quality: "auto" },
    { kind: "image", model: "gen4.5", aspect_ratio: "9:16", quality: "low" },
    { kind: "video", model: "openai/gpt-image-2.5-sunburst", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false },
    { kind: "video", model: "openai/gpt-image-2.5-flare", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false },
    { kind: "video", model: "gpt_image_2_5_sunburst", duration: 2, resolution: "720p", aspect_ratio: "9:16", generate_audio: false },
    { kind: "video", model: "gpt_image_2_5_flare", duration: 2, resolution: "720p", aspect_ratio: "9:16", generate_audio: false },
  ])("rejects unsupported model/kind combination %j", (input) => {
    const parsed = characterSettings.safeParse(input);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.message === "Model does not support this media kind")).toBe(true);
    }
  });

  it("still accepts valid image and video settings", () => {
    expect(characterSettings.safeParse({
      kind: "image", model: "openai/gpt-image-2.5-sunburst", aspect_ratio: "1:1", quality: "auto",
    }).success).toBe(true);
    expect(characterSettings.safeParse({
      kind: "video", model: "bytedance/seedance-2.5", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false,
    }).success).toBe(true);
    expect(characterSettings.safeParse({
      kind: "video", model: "runway/gen-4.5", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false,
    }).success).toBe(true);
  });
});

describe("characterMediaSchemas validation guards", () => {
  const validSha = "a".repeat(64);
  const validConsent = {
    mode: "live" as const,
    allow_media_calls: true as const,
    max_budget_micro_usd: "100000",
    max_generation_micro_usd: "50000",
    allow_reference_disclosure: false,
    allow_result_access: true as const,
  };
  const validRequest = {
    kind: "image" as const,
    model: "openai/gpt-image-2.5-sunburst",
    aspect_ratio: "1:1",
    quality: "auto" as const,
    prompt: "Portrait in warm studio light.",
  };

  it("rejects whitespace-only prompts for OpenRouter image and video requests", () => {
    expect(characterRequest.safeParse({ ...validRequest, prompt: "   \n\t  " }).success).toBe(false);
    expect(
      characterRequest.safeParse({
        kind: "video",
        model: "bytedance/seedance-2.5",
        duration: 4,
        resolution: "720p",
        aspect_ratio: "16:9",
        generate_audio: false,
        prompt: "   ",
      }).success,
    ).toBe(false);
    expect(characterRequest.safeParse(validRequest).success).toBe(true);
  });

  it("rejects blank-rendering-only prompts and public work titles", () => {
    // U+200B/U+2060/U+FEFF and the Hangul/Braille blank fillers survive
    // trim(), so these passed the trim-based blank checks while
    // displaying as nothing.
    for (const blank of ["\u200b", "\u2060\ufeff", "\u2800", "\u3164", " \u200d "]) {
      expect(
        characterRequest.safeParse({ ...validRequest, prompt: blank }).success,
        JSON.stringify(blank),
      ).toBe(false);
      expect(
        characterConsent.safeParse({ ...validConsent, public_work_title: blank })
          .success,
        JSON.stringify(blank),
      ).toBe(false);
    }
    expect(
      characterRequest.safeParse({
        ...validRequest,
        prompt: "portrait\u200dteam",
      }).success,
    ).toBe(true);
  });

  it("reads retained reviews accepted under the trim-only rule while creation stays strict", () => {
    const retainedReview = {
      workflow: {
        workflow_id: "wf_1",
        room_id: "room_1",
        revision: 1,
        kind: "image" as const,
        state: "running" as const,
        execution_mode: "live" as const,
        job_id: null,
        stopped: false,
        result_access_allowed: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      request: validRequest,
      consent: validConsent,
      room_revision: 1,
      role_snapshot: {
        role_id: "role_1",
        role: "artist" as const,
        agent_id: "agent_1",
        agent_version: 1,
        assigned_at: "2026-12-01T00:00:00Z",
      },
      context_snapshot: [],
      input_artifact_ids: ["art_1"],
    };
    // U+2800 passed the previous trim-only checks, so a stored review
    // carrying it in either field must stay readable...
    expect(
      characterReview.safeParse({
        ...retainedReview,
        request: { ...validRequest, prompt: "\u2800" },
      }).success,
    ).toBe(true);
    expect(
      characterReview.safeParse({
        ...retainedReview,
        consent: { ...validConsent, public_work_title: "\u2800" },
      }).success,
    ).toBe(true);
    // ...while creating the same values is refused.
    const create = {
      expected_room_revision: 1,
      role_id: "role_1",
      client_key: "client_1",
      request: validRequest,
      consent: validConsent,
      context_ids: [],
      input_artifact_ids: ["art_1"],
    };
    expect(characterCreate.safeParse(create).success).toBe(true);
    expect(
      characterCreate.safeParse({
        ...create,
        request: { ...validRequest, prompt: "\u2800" },
      }).success,
    ).toBe(false);
    expect(
      characterCreate.safeParse({
        ...create,
        consent: { ...validConsent, public_work_title: "\u2800" },
      }).success,
    ).toBe(false);
  });

  it("rejects characterConsent when max_generation_micro_usd exceeds max_budget_micro_usd", () => {
    expect(characterConsent.safeParse(validConsent).success).toBe(true);
    expect(
      characterConsent.safeParse({
        ...validConsent,
        max_budget_micro_usd: "100000",
        max_generation_micro_usd: "100000",
      }).success,
    ).toBe(true);
    expect(
      characterConsent.safeParse({
        ...validConsent,
        max_budget_micro_usd: "100000",
        max_generation_micro_usd: "100001",
      }).success,
    ).toBe(false);
  });

  it("refuses a create carrying references without reference-disclosure consent", () => {
    const pin = {
      artifact_id: "art_1",
      owner_id: "owner_1",
      project_id: "proj_1",
      sha256: validSha,
      mime_type: "image/png" as const,
    };
    const create = {
      expected_room_revision: 1,
      role_id: "role_1",
      client_key: "key_1",
      request: validRequest,
      consent: validConsent,
      context_ids: [],
      input_artifact_ids: ["art_1"],
    };
    // Prompt-only with disclosure refused stays valid, as before.
    expect(characterCreate.safeParse(create).success).toBe(true);
    const withReference = {
      ...create,
      request: {
        ...validRequest,
        input_references: [
          { type: "image" as const, role: "identity" as const, artifact: pin },
        ],
      },
    };
    const refused = characterCreate.safeParse(withReference);
    expect(refused.success).toBe(false);
    if (!refused.success) {
      expect(refused.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["consent", "allow_reference_disclosure"],
          }),
        ]),
      );
    }
    expect(
      characterCreate.safeParse({
        ...withReference,
        consent: { ...validConsent, allow_reference_disclosure: true },
      }).success,
    ).toBe(true);
    // Keyframes are disclosed the same way.
    expect(
      characterCreate.safeParse({
        ...create,
        request: {
          kind: "video" as const,
          model: "bytedance/seedance-2.5",
          duration: 4,
          resolution: "720p",
          aspect_ratio: "16:9",
          generate_audio: false,
          prompt: "Slow push-in on the portrait.",
          frame_images: [{ frame_type: "first_frame" as const, artifact: pin }],
        },
      }).success,
    ).toBe(false);
  });

  it("enforces strict model_recommendations and matching reference pin artifact_id in characterCapabilities", () => {
    const baseCapabilities = {
      version: "character-room-capabilities-v1" as const,
      available: true,
      reason: null,
      reference_transport: "private_inline_images" as const,
      live_avatar_available: false as const,
      recipes: [],
      model_recommendations: {
        image: { recommended_model_id: "openai/gpt-image-2.5-sunburst", alternative_model_ids: [] },
      },
      references: [
        {
          artifact_id: "art_1",
          title: "Headshot",
          pin: {
            artifact_id: "art_1",
            owner_id: "owner_1",
            project_id: "proj_1",
            sha256: validSha,
            mime_type: "image/png" as const,
          },
        },
      ],
    };
    expect(characterCapabilities.safeParse(baseCapabilities).success).toBe(true);

    expect(
      characterCapabilities.safeParse({
        ...baseCapabilities,
        model_recommendations: {
          ...baseCapabilities.model_recommendations,
          unexpected_key: true,
        },
      }).success,
    ).toBe(false);

    expect(
      characterCapabilities.safeParse({
        ...baseCapabilities,
        references: [
          {
            ...baseCapabilities.references[0],
            artifact_id: "art_1",
            pin: { ...baseCapabilities.references[0].pin, artifact_id: "art_2" },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate reference_types, context_ids, review input_artifact_ids, and shared budget room_ids", () => {
    const validRecipe = {
      recipe_id: "recipe_1",
      request: { kind: "image" as const, model: "openai/gpt-image-2.5-sunburst", aspect_ratio: "1:1", quality: "auto" as const },
      max_references: 2,
      reference_types: ["image" as const],
      max_frame_images: 0,
      upper_bound_micro_usd: "10000",
      available: true,
      reason: null,
    };
    expect(characterRecipe.safeParse(validRecipe).success).toBe(true);
    expect(characterRecipe.safeParse({ ...validRecipe, reference_types: ["image", "image"] }).success).toBe(false);

    const validCreate = {
      expected_room_revision: 1,
      role_id: "role_1",
      client_key: "key_1",
      request: validRequest,
      consent: validConsent,
      context_ids: ["ctx_1", "ctx_2"],
      input_artifact_ids: ["art_1"],
    };
    expect(characterCreate.safeParse(validCreate).success).toBe(true);
    expect(characterCreate.safeParse({ ...validCreate, context_ids: ["ctx_1", "ctx_1"] }).success).toBe(false);

    const validReview = {
      workflow: {
        workflow_id: "wf_1",
        room_id: "room_1",
        revision: 1,
        kind: "image" as const,
        state: "running" as const,
        execution_mode: "live" as const,
        job_id: null,
        stopped: false,
        result_access_allowed: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      request: validRequest,
      consent: validConsent,
      room_revision: 1,
      role_snapshot: {
        role_id: "role_1",
        role: "artist" as const,
        agent_id: "agent_1",
        agent_version: 1,
        assigned_at: "2026-12-01T00:00:00Z",
      },
      context_snapshot: [],
      input_artifact_ids: ["art_1", "art_2"],
    };
    expect(characterReview.safeParse(validReview).success).toBe(true);
    expect(characterReview.safeParse({ ...validReview, input_artifact_ids: ["art_1", "art_1"] }).success).toBe(false);
    const contextEntry = {
      context_id: "ctx_1",
      kind: "note" as const,
      title: "Note",
      text: "Body",
      path: null,
      url: null,
      content_hash: `sha256:${"b".repeat(64)}`,
      provenance: "owner_provided_unverified" as const,
      created_at: "2026-12-01T00:00:00Z",
    };
    expect(
      characterReview.safeParse({
        ...validReview,
        context_snapshot: [contextEntry],
      }).success,
    ).toBe(true);
    expect(
      characterReview.safeParse({
        ...validReview,
        context_snapshot: [contextEntry, { ...contextEntry, title: "Again" }],
      }).success,
    ).toBe(false);

    const validSharedBudget = {
      budget_id: "budget_1",
      name: "Team budget",
      room_ids: ["room_1", "room_2"],
      limit_micro_usd: "500000",
    };
    expect(characterSharedBudget.safeParse(validSharedBudget).success).toBe(true);
    expect(characterSharedBudget.safeParse({ ...validSharedBudget, room_ids: ["room_1", "room_1"] }).success).toBe(false);

    const validJob = {
      job_id: "job_1",
      revision: 1,
      kind: "image" as const,
      model: "recraft/recraft-v4",
      state: "completed" as const,
      stopped: false,
      reservation: "settled" as const,
      held_micro_usd: "1000",
      actual_micro_usd: "1000",
      artifact_ids: ["art_1", "art_2"],
      error_code: null,
      cancel_capability: "stop_future_steps_only" as const,
      bank_state: "settled" as const,
    };
    expect(characterJob.safeParse(validJob).success).toBe(true);
    expect(characterJob.safeParse({ ...validJob, artifact_ids: ["art_1", "art_1"] }).success).toBe(false);
  });
});

describe("unavailable reason must contain visible text", () => {
  const blanks = [
    "\u2800",
    "\u115F\u1160",
    "\u3164",
    "\uFFA0",
    "\u200B",
    "\u200D",
    " \u2800 ",
  ];

  it("rejects blank-rendering-only reasons in characterCapabilities", () => {
        const validSha = "a".repeat(64);
    const baseCapabilities = {
      version: "character-room-capabilities-v1" as const,
      available: true,
      reason: null,
      reference_transport: "private_inline_images" as const,
      live_avatar_available: false as const,
      recipes: [],
      model_recommendations: {
                image: { recommended_model_id: "openai/gpt-image-2.5-sunburst", alternative_model_ids: [] },
      },
      references: [
        {
          artifact_id: "art_1",
          title: "Headshot",
          pin: {
            artifact_id: "art_1",
            owner_id: "owner_1",
            project_id: "proj_1",
            sha256: validSha,
            mime_type: "image/png" as const,
          },
        },
      ],
    };
    expect(characterCapabilities.safeParse(baseCapabilities).success).toBe(true);
    for (const blank of blanks) {
      expect(
        characterCapabilities.safeParse({
          ...baseCapabilities,
          available: false,
          reason: blank,
        }).success,
      ).toBe(false);
    }
    // Visible text still passes; a missing reason is still rejected.
    expect(
      characterCapabilities.safeParse({
        ...baseCapabilities,
        available: false,
        reason: "Character generation is disabled for this room",
      }).success,
    ).toBe(true);
    expect(
      characterCapabilities.safeParse({
        ...baseCapabilities,
        available: false,
        reason: null,
      }).success,
    ).toBe(false);
  });

  it("rejects blank-rendering-only reasons in characterRecipe", () => {
    const validRecipe = {
      recipe_id: "recipe_1",
      request: { kind: "image" as const, model: "openai/gpt-image-2.5-sunburst", aspect_ratio: "1:1", quality: "auto" as const },
      max_references: 2,
      reference_types: ["image" as const],
      max_frame_images: 0,
      upper_bound_micro_usd: "10000",
            available: true,
      reason: null,
    };
    expect(characterRecipe.safeParse(validRecipe).success).toBe(true);
    for (const blank of blanks) {
      expect(
        characterRecipe.safeParse({
          ...validRecipe,
          available: false,
          upper_bound_micro_usd: null,
          reason: blank,
        }).success,
      ).toBe(false);
    }
    expect(
      characterRecipe.safeParse({
        ...validRecipe,
        available: false,
        upper_bound_micro_usd: null,
        reason: "No GPU capacity",
      }).success,
    ).toBe(true);
  });
});
