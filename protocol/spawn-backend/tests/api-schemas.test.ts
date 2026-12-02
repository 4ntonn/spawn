import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

describe("API schemas run transform", () => {
  it("merges partial usage object with top-level spent_micro_usd and held_micro_usd", () => {
    const parsed = run.parse({
      run_id: "run-1",
      revision: 1,
      state: "running",
      spent_micro_usd: "1200",
      held_micro_usd: "500",
      usage: { spent_micro_usd: "1200" },
    });
    expect(parsed.usage).toEqual({
      spent_micro_usd: "1200",
      held_micro_usd: "500",
    });

    const emptyUsage = run.parse({
      run_id: "run-2",
      revision: 1,
      state: "succeeded",
      spent_micro_usd: "300",
      held_micro_usd: "0",
      usage: {},
    });
    expect(emptyUsage.usage).toEqual({
      spent_micro_usd: "300",
      held_micro_usd: "0",
    });
  });

  it("selects the attempt with the highest attempt number regardless of array order", () => {
    const parsed = run.parse({
      run_id: "run-3",
      revision: 2,
      state: "succeeded",
      attempts: [
        { attempt_id: "att-2", number: 2, state: "succeeded", error_code: null },
        { attempt_id: "att-1", number: 1, state: "failed", error_code: "TIMEOUT" },
      ],
    });
    expect(parsed.attempt_id).toBe("att-2");
    expect(parsed.attempt_count).toBe(2);
    expect(parsed.error).toBeNull();
  });
});
