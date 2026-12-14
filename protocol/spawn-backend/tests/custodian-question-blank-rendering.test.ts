import { describe, expect, it } from "vitest";
import { custodianQuestionSchema } from "../src/core/room-custodian";

describe("custodian question", () => {
  it("refuses a question of only blank-rendering characters", () => {
    expect(
      custodianQuestionSchema.safeParse({ question: "What services run here?" })
        .success,
    ).toBe(true);
    for (const question of ["\u200b", "\u2800\u115f", " \u200b "]) {
      expect(custodianQuestionSchema.safeParse({ question }).success).toBe(
        false,
      );
    }
  });
});
