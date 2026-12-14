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

  it("rejects empty or whitespace-only output at its own path", () => {
    for (const bad of ["", "   "]) {
      const parsed = run.safeParse({ ...baseRun, output: bad });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["output"]);
        expect(parsed.error.issues[0]?.message).toBe(
          "run.output must contain nonblank text when present",
        );
      }
    }
  });

  it("preserves native trim-only output bytes", () => {
    for (const output of ["\u200b", "\u2800", "\u0007", "\uFFF9", "\u{13430}", "Cafe\u0301"]) {
      expect(run.parse({ ...baseRun, output }).output).toBe(output);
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
