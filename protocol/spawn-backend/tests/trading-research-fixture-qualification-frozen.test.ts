import { describe, expect, it } from "vitest";
import { RESEARCH_FIXTURE_QUALIFICATION } from "../src/trading/trusted-research-contracts";

describe("research fixture qualification", () => {
  it("cannot be rewritten through its export", () => {
    expect(Object.isFrozen(RESEARCH_FIXTURE_QUALIFICATION)).toBe(true);
    expect(() => {
      (RESEARCH_FIXTURE_QUALIFICATION as { authentication: string }).authentication =
        "qualified";
    }).toThrow(TypeError);
    expect(RESEARCH_FIXTURE_QUALIFICATION.authentication).toBe("unqualified");
  });
});
