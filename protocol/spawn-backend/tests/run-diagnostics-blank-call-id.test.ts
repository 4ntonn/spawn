import { describe, expect, it } from "vitest";
import { runDiagnostics } from "../../src/api/schemas";

function makeDiagnostics(callId: string) {
  return {
    calls: [
      {
        call_id: callId,
        state: "settled" as const,
        held_micro_usd: "100",
        spent_micro_usd: "80",
        diagnostic: { version: 1 as const, evidence_complete: true },
      },
    ],
  };
}

describe("blank-rendering runDiagnostics call_id", () => {
  it("rejects a call_id that renders as nothing", () => {
    for (const callId of ["", "  ", "\u200b", "\u2800", "\u0007", " \u200b\u2800"]) {
      const parsed = runDiagnostics.safeParse(makeDiagnostics(callId));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["calls", 0, "call_id"],
              message: "runDiagnostics call_id must contain visible text",
            }),
          ]),
        );
      }
    }
  });

  it("accepts a visible call_id, including spaces and punctuation", () => {
    expect(runDiagnostics.safeParse(makeDiagnostics("call-1")).success).toBe(true);
    expect(runDiagnostics.safeParse(makeDiagnostics("call 1: a/b")).success).toBe(true);
    expect(runDiagnostics.safeParse({ calls: [] }).success).toBe(true);
  });
});
