import { describe, expect, it } from "vitest";
import {
  characterConsent,
  characterRecipe,
  characterSharedBudget,
} from "../../src/api/characterMediaSchemas";

const validConsent = {
  mode: "live" as const,
  allow_media_calls: true as const,
  max_budget_micro_usd: "100000",
  max_generation_micro_usd: "50000",
  allow_reference_disclosure: false,
  allow_result_access: true as const,
};

const validRecipe = {
  recipe_id: "recipe_1",
  request: {
    kind: "image" as const,
    model: "openai/gpt-image-2.5-sunburst",
    aspect_ratio: "1:1",
    quality: "auto" as const,
  },
  max_references: 2,
  max_frame_images: 0,
  upper_bound_micro_usd: "10000",
  available: true,
  reason: null,
};

const validSharedBudget = {
  budget_id: "budget_1",
  name: "Team budget",
  room_ids: ["room_1"],
  limit_micro_usd: "500000",
};

describe("characterMediaSchemas safeParse amount guards", () => {
  it("returns success: false without throwing on malformed amount strings in characterConsent", () => {
    for (const bad of ["abc", "1.5", "-10", "", "01", "0"]) {
      expect(
        characterConsent.safeParse({
          ...validConsent,
          max_budget_micro_usd: bad,
        }).success,
        `max_budget_micro_usd=${bad}`,
      ).toBe(false);
      expect(
        characterConsent.safeParse({
          ...validConsent,
          max_generation_micro_usd: bad,
        }).success,
        `max_generation_micro_usd=${bad}`,
      ).toBe(false);
    }

    const exceeded = characterConsent.safeParse({
      ...validConsent,
      max_budget_micro_usd: "50000",
      max_generation_micro_usd: "50001",
    });
    expect(exceeded.success).toBe(false);
    if (!exceeded.success) {
      expect(exceeded.error.issues[0]?.path).toEqual([
        "max_generation_micro_usd",
      ]);
    }
  });

  it("returns success: false without throwing on malformed upper_bound_micro_usd in characterRecipe", () => {
    for (const bad of ["abc", "1.5", "-5", "0"]) {
      expect(
        characterRecipe.safeParse({
          ...validRecipe,
          upper_bound_micro_usd: bad,
        }).success,
        bad,
      ).toBe(false);
    }
    expect(characterRecipe.safeParse(validRecipe).success).toBe(true);
  });

  it("returns success: false without throwing on malformed limit_micro_usd in characterSharedBudget", () => {
    for (const bad of ["abc", "1.5", "-5", "0"]) {
      expect(
        characterSharedBudget.safeParse({
          ...validSharedBudget,
          limit_micro_usd: bad,
        }).success,
        bad,
      ).toBe(false);
    }
    expect(characterSharedBudget.safeParse(validSharedBudget).success).toBe(
      true,
    );
  });
});
