import { describe, expect, it } from "vitest";
import {
  RESEARCH_CLAIMS,
  RESEARCH_CONTROLS,
  RESEARCH_EVIDENCE_CLASSES,
  RESEARCH_EXPERIMENT_LIMITS,
  RESEARCH_MATCHING_DIMENSIONS,
  RESEARCH_RESOURCE_CATEGORIES,
} from "../../src/api/researchExperimentSchemas";

describe("research experiment vocabularies", () => {
  it("cannot be widened or weakened through their exports", () => {
    for (const vocab of [
      RESEARCH_CLAIMS,
      RESEARCH_CONTROLS,
      RESEARCH_MATCHING_DIMENSIONS,
      RESEARCH_RESOURCE_CATEGORIES,
      RESEARCH_EVIDENCE_CLASSES,
    ]) {
      expect(Object.isFrozen(vocab)).toBe(true);
      expect(() => (vocab as string[]).push("evil")).toThrow(TypeError);
    }
    expect(Object.isFrozen(RESEARCH_EXPERIMENT_LIMITS)).toBe(true);
    expect(RESEARCH_CONTROLS).toContain("no_memory");
    expect(RESEARCH_EXPERIMENT_LIMITS.conditions).toBe(32);
  });
});
