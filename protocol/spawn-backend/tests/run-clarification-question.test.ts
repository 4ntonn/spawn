import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

function awaiting(question: string) {
  return {
    run_id: "run_1",
    revision: 1,
    state: "awaiting_input" as const,
    clarification: { clarification_id: "clar_1", question },
  };
}

describe("run clarification question", () => {
  it("must contain visible text, like its clarification_id", () => {
    for (const blank of ["", "   ", "\u200b\u2800", "\u0085"]) {
      expect(run.safeParse(awaiting(blank)).success, JSON.stringify(blank)).toBe(false);
    }
    expect(run.safeParse(awaiting("Which account should this use?")).success).toBe(true);
  });
});
