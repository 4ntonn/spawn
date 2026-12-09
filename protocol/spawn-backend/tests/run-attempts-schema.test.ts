import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const baseRun = {
  run_id: "run_1",
  revision: 1,
  state: "failed" as const,
};

describe("run.attempts uniqueness guards", () => {
  it("accepts distinct attempt_id and number entries and selects the highest attempt", () => {
    const parsed = run.safeParse({
      ...baseRun,
      attempts: [
        { attempt_id: "att_1", number: 1, state: "failed", error_code: "TIMEOUT" },
        { attempt_id: "att_2", number: 2, state: "failed", error_code: "RATE_LIMITED" },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.attempt_id).toBe("att_2");
      expect(parsed.data.attempt_count).toBe(2);
      expect(parsed.data.error?.code).toBe("RATE_LIMITED");
    }
  });

  it("rejects duplicate attempt_id or duplicate attempt number in run.attempts", () => {
    const dupId = run.safeParse({
      ...baseRun,
      attempts: [
        { attempt_id: "att_1", number: 1, state: "failed", error_code: null },
        { attempt_id: "att_1", number: 2, state: "failed", error_code: null },
      ],
    });
    expect(dupId.success).toBe(false);

    const dupNumber = run.safeParse({
      ...baseRun,
      attempts: [
        { attempt_id: "att_1", number: 1, state: "failed", error_code: null },
        { attempt_id: "att_2", number: 1, state: "failed", error_code: "TIMEOUT" },
      ],
    });
    expect(dupNumber.success).toBe(false);
  });
});
