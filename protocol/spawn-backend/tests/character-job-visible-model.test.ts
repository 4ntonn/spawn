import { describe, expect, it } from "vitest";
import { characterJob } from "../../src/api/characterMediaSchemas";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
const job = {
  job_id: "job_1",
  revision: 1,
  kind: "image" as const,
  model: "recraft/recraft-v4",
  state: "completed" as const,
  stopped: false,
  reservation: "settled" as const,
  held_micro_usd: "1000",
  actual_micro_usd: "1000",
  artifact_ids: ["art_1"],
  error_code: null,
  cancel_capability: "stop_future_steps_only" as const,
  bank_state: "settled" as const,
};

describe("character job model visibility", () => {
  it("accepts a visible model name", () => {
    expect(characterJob.safeParse(job).success).toBe(true);
  });

  it("refuses a blank-rendering model name", () => {
    for (const blank of BLANK) {
      const parsed = characterJob.safeParse({ ...job, model: blank });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues.map((i) => i.path)).toContainEqual(["model"]);
    }
  });
});
