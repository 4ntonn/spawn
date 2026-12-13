import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const baseRun = { run_id: "run-1", revision: 1, state: "succeeded" as const };
const blank = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

describe("run output and error message visible-text guards", () => {
  it("accepts visible output, and null/absent output", () => {
    expect(run.safeParse(baseRun).success).toBe(true);
    expect(run.safeParse({ ...baseRun, output: null }).success).toBe(true);
    expect(run.safeParse({ ...baseRun, output: "\u200bDone\u2800" }).success).toBe(true);
    expect(
      run.safeParse({
        ...baseRun,
        state: "failed",
        error: { code: "TIMEOUT", message: "Timed out" },
      }).success,
    ).toBe(true);
  });

  it("rejects blank-rendering output at its own path", () => {
    for (const bad of blank) {
      const parsed = run.safeParse({ ...baseRun, output: bad });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["output"]);
        expect(parsed.error.issues[0]?.message).toBe(
          "run.output must contain visible text when present",
        );
      }
    }
  });

  it("rejects a blank-rendering error message at its own path", () => {
    for (const bad of blank) {
      const parsed = run.safeParse({
        ...baseRun,
        state: "failed",
        error: { code: "TIMEOUT", message: bad },
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["error", "message"]);
        expect(parsed.error.issues[0]?.message).toBe(
          "run.error.message must contain visible text",
        );
      }
    }
  });
});
