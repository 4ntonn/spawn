import { describe, expect, it } from "vitest";
import { characterConsent } from "../../src/api/characterMediaSchemas";

function makeConsent(public_work_title: string) {
  return {
    mode: "live" as const,
    allow_media_calls: true as const,
    max_budget_micro_usd: "1000",
    allow_reference_disclosure: false,
    allow_result_access: true as const,
    public_work_title,
  };
}

describe("character public work title must be visible", () => {
  it("accepts a visible title", () => {
    expect(characterConsent.safeParse(makeConsent("Launch film")).success).toBe(true);
  });

  it.each(["\u200b", "\u2800", "\uFFF9", "\u{13430}"])(
    "rejects a blank-rendering title %j",
    (title) => {
      expect(characterConsent.safeParse(makeConsent(title)).success).toBe(false);
    },
  );
});
