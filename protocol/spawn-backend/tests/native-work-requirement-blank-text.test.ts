import { describe, expect, it } from "vitest";
import { nativeWorkRequirementAnalysis } from "../src/core/native-work-requirement";

const base = {
  required_capabilities: ["research.cited_findings"],
  unmet_requirements: ["needs a cited source"],
  requires_additional_authority: false,
  rationale: "the room cannot browse the web",
};

// Values that render as nothing: empty, whitespace, zero-width space,
// braille blank, NEL, BEL, interlinear annotation anchor, Egyptian
// format control.
const BLANKS = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

describe("nativeWorkRequirementAnalysis blank-rendering text", () => {
  it("accepts visible unmet_requirements and rationale, caps kept", () => {
    expect(nativeWorkRequirementAnalysis.parse(base)).toEqual(base);
    expect(
      nativeWorkRequirementAnalysis.safeParse({
        ...base,
        unmet_requirements: [],
      }).success,
    ).toBe(true);
    expect(
      nativeWorkRequirementAnalysis.safeParse({
        ...base,
        rationale: "x".repeat(1025),
      }).success,
    ).toBe(false);
    expect(
      nativeWorkRequirementAnalysis.safeParse({
        ...base,
        unmet_requirements: ["x".repeat(513)],
      }).success,
    ).toBe(false);
  });

  it("refuses a blank-rendering rationale at its own path", () => {
    for (const blank of BLANKS) {
      const result = nativeWorkRequirementAnalysis.safeParse({
        ...base,
        rationale: blank,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((i) => i.path.join("."))).toContain(
          "rationale",
        );
      }
    }
  });

  it("refuses a blank-rendering unmet_requirements entry at its own path", () => {
    for (const blank of BLANKS) {
      const result = nativeWorkRequirementAnalysis.safeParse({
        ...base,
        unmet_requirements: ["needs a cited source", blank],
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((i) => i.path.join("."))).toContain(
          "unmet_requirements.1",
        );
      }
    }
  });
});
