import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const twoAttempts = [
  { attempt_id: "att-1", number: 1, state: "failed", error_code: "TIMEOUT" },
  { attempt_id: "att-2", number: 2, state: "succeeded", error_code: null },
];

describe("run.attempt_count lower bound", () => {
  it("accepts attempt_count greater than or equal to attempts.length", () => {
    expect(
      run.safeParse({
        run_id: "run-1",
        revision: 1,
        state: "succeeded",
        attempt_count: 2,
        attempts: twoAttempts,
      }).success,
    ).toBe(true);

    expect(
      run.safeParse({
        run_id: "run-2",
        revision: 1,
        state: "succeeded",
        attempt_count: 3,
        attempts: twoAttempts,
      }).success,
    ).toBe(true);
  });

  it("rejects attempt_count smaller than attempts.length", () => {
    const parsed = run.safeParse({
      run_id: "run-3",
      revision: 1,
      state: "succeeded",
      attempt_count: 1,
      attempts: twoAttempts,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(["attempt_count"]);
    }
  });
});
