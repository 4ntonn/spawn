import { describe, expect, it } from "vitest";
import {
  autonomousMandateSchema,
  DEFAULT_AUTONOMOUS_MANDATE,
} from "../src/trading/autonomous-contracts";

describe("autonomous mandate consensus model calls", () => {
  it("accepts rules with no model calls and consensus with some", () => {
    expect(autonomousMandateSchema.safeParse(DEFAULT_AUTONOMOUS_MANDATE).success).toBe(true);
    expect(
      autonomousMandateSchema.safeParse({
        ...DEFAULT_AUTONOMOUS_MANDATE,
        decision_mode: "fixture_consensus",
        max_model_calls: 4,
      }).success,
    ).toBe(true);
  });

  it("refuses fixture_consensus with zero model calls", () => {
    const parsed = autonomousMandateSchema.safeParse({
      ...DEFAULT_AUTONOMOUS_MANDATE,
      decision_mode: "fixture_consensus",
      max_model_calls: 0,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["max_model_calls"] }),
        ]),
      );
  });
});
