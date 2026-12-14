import { describe, expect, it } from "vitest";
import {
  RESEARCH_CLAIMS,
  RESEARCH_CONTROLS,
  RESEARCH_EVIDENCE_CLASSES,
  RESEARCH_EXPERIMENT_LIMITS,
  RESEARCH_MATCHING_DIMENSIONS,
  RESEARCH_RESOURCE_CATEGORIES,
} from "../../src/api/researchExperimentSchemas";

describe("research experiment limits and vocabularies", () => {
  it("cannot be raised or widened through their exports", () => {
    expect(Object.isFrozen(RESEARCH_EXPERIMENT_LIMITS)).toBe(true);
    for (const vocab of [
      RESEARCH_CLAIMS,
      RESEARCH_CONTROLS,
      RESEARCH_MATCHING_DIMENSIONS,
      RESEARCH_RESOURCE_CATEGORIES,
      RESEARCH_EVIDENCE_CLASSES,
    ]) {
      expect(Object.isFrozen(vocab)).toBe(true);
    }
    expect(() =>
      (RESEARCH_EXPERIMENT_LIMITS as { tasks: number }).tasks = 999_999,
    ).toThrow();
    expect(() =>
      (RESEARCH_CONTROLS as unknown as string[]).push("injected_control"),
    ).toThrow();
    expect(RESEARCH_EXPERIMENT_LIMITS.tasks).toBe(2_000);
    expect(RESEARCH_CONTROLS).toContain("no_memory");
    expect(RESEARCH_CONTROLS).not.toContain("injected_control");
  });
});
