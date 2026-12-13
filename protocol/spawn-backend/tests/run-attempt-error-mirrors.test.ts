import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const attempts = [
  { attempt_id: "att_1", number: 1, state: "failed", error_code: "TIMEOUT" },
  {
    attempt_id: "att_2",
    number: 2,
    state: "failed",
    error_code: "RATE_LIMITED",
  },
];

const baseRun = { run_id: "run_1", revision: 1, state: "failed" as const };

describe("run top-level attempt_id/error mirrors", () => {
  it("accepts mirrors that match the latest attempt, and derives absent ones", () => {
    const explicit = run.safeParse({
      ...baseRun,
      attempt_id: "att_2",
      error: { code: "RATE_LIMITED", message: "Rate limited, retry later" },
      attempts,
    });
    expect(explicit.success).toBe(true);

    const derived = run.safeParse({ ...baseRun, attempts });
    expect(derived.success).toBe(true);
    if (derived.success) {
      expect(derived.data.attempt_id).toBe("att_2");
      expect(derived.data.error?.code).toBe("RATE_LIMITED");
    }
  });

  it("rejects a stale or foreign top-level attempt_id beside a complete attempts list", () => {
    for (const attempt_id of ["att_1", "att_9"]) {
      const parsed = run.safeParse({ ...baseRun, attempt_id, attempts });
      expect(parsed.success, attempt_id).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["attempt_id"]);
      }
    }
  });

  it("rejects a top-level error that disagrees with the latest attempt", () => {
    const stale = run.safeParse({
      ...baseRun,
      error: { code: "TIMEOUT", message: "timeout" },
      attempts,
    });
    expect(stale.success).toBe(false);
    if (!stale.success) {
      expect(stale.error.issues[0]?.path).toEqual(["error", "code"]);
    }

    const afterSuccess = run.safeParse({
      ...baseRun,
      state: "succeeded",
      error: { code: "TIMEOUT", message: "timeout" },
      attempts: [
        attempts[0],
        { attempt_id: "att_2", number: 2, state: "succeeded", error_code: null },
      ],
    });
    expect(afterSuccess.success).toBe(false);
  });

  it("does not derive either missing mirror from a truncated attempt history", () => {
    const partial = { ...baseRun, attempts, attempt_count: 3 };
    const explicitId = run.parse({ ...partial, attempt_id: "att_3" });
    expect(explicitId.attempt_id).toBe("att_3");
    expect(explicitId.error).toBeNull();

    const error = { code: "OTHER", message: "Unlisted attempt failed" };
    const explicitError = run.parse({ ...partial, error });
    expect(explicitError.attempt_id).toBeUndefined();
    expect(explicitError.error).toEqual(error);

    const neither = run.parse(partial);
    expect(neither.attempt_id).toBeUndefined();
    expect(neither.error).toBeNull();
  });

  it("does not second-guess mirrors when the attempts list is partial or absent", () => {
    // attempt_count above attempts.length means the list is truncated:
    // the latest attempt overall may not be listed.
    expect(
      run.safeParse({
        ...baseRun,
        attempt_count: 3,
        attempt_id: "att_3",
        error: { code: "TIMEOUT", message: "timeout" },
        attempts,
      }).success,
    ).toBe(true);
    expect(
      run.safeParse({
        ...baseRun,
        attempt_id: "att_1",
        error: { code: "TIMEOUT", message: "timeout" },
      }).success,
    ).toBe(true);
  });

  it("rejects a succeeded run carrying an error, stated or derived from its latest attempt", () => {
    const stated = run.safeParse({
      ...baseRun,
      state: "succeeded",
      error: { code: "TIMEOUT", message: "timeout" },
    });
    expect(stated.success).toBe(false);
    if (!stated.success) {
      expect(stated.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["error"],
            message: "run.error must be null when run.state is succeeded",
          }),
        ]),
      );
    }
    expect(
      run.safeParse({
        ...baseRun,
        state: "succeeded",
        attempts: [
          { attempt_id: "att_1", number: 1, state: "failed", error_code: "TIMEOUT" },
        ],
      }).success,
    ).toBe(false);
    expect(
      run.safeParse({ ...baseRun, state: "succeeded", error: null }).success,
    ).toBe(true);
  });

  it("rejects a blank-rendering error code, stated or on the latest attempt", () => {
    for (const code of ["", " ", "\u200b"]) {
      const parsed = run.safeParse({
        ...baseRun,
        error: { code, message: "" },
      });
      expect(parsed.success, JSON.stringify(code)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["error", "code"] }),
          ]),
        );
      }
    }
    const derived = run.safeParse({
      ...baseRun,
      attempts: [
        { attempt_id: "att_1", number: 1, state: "failed", error_code: " " },
      ],
    });
    expect(derived.success).toBe(false);
    if (!derived.success) {
      expect(derived.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["attempts", 0, "error_code"],
          }),
        ]),
      );
    }
  });

  it("rejects a terminal run whose latest attempt ended the opposite way", () => {
    for (const [state, attemptState] of [
      ["succeeded", "failed"],
      ["failed", "succeeded"],
      ["cancelled", "succeeded"],
      ["cancelled", "failed"],
    ] as const) {
      const parsed = run.safeParse({
        ...baseRun,
        state,
        error: null,
        attempts: [
          { attempt_id: "att_1", number: 1, state: attemptState, error_code: null },
        ],
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["state"],
              message: "run.state must match the latest attempt state",
            }),
          ]),
        );
      }
    }
  });

  it("accepts matching terminal states, a retrying run, and a truncated history", () => {
    for (const [state, attemptState] of [
      ["succeeded", "succeeded"],
      ["failed", "failed"],
      ["running", "failed"],
    ] as const) {
      expect(
        run.safeParse({
          ...baseRun,
          state,
          error: null,
          attempts: [
            { attempt_id: "att_1", number: 1, state: attemptState, error_code: null },
          ],
        }).success,
      ).toBe(true);
    }
    expect(
      run.safeParse({
        ...baseRun,
        state: "succeeded",
        error: null,
        attempt_count: 2,
        attempts: [
          { attempt_id: "att_1", number: 1, state: "failed", error_code: null },
        ],
      }).success,
    ).toBe(true);
  });  
});
