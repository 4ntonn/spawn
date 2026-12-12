import { describe, expect, it } from "vitest";
import { runDiagnostics } from "../../src/api/schemas";

function makeDiagnostics(
  spentMicroUsd: string | null,
  settledMicroUsd?: string,
) {
  return {
    calls: [
      {
        call_id: "call-1",
        state: "settled" as const,
        held_micro_usd: "100",
        spent_micro_usd: spentMicroUsd,
        diagnostic: {
          version: 1 as const,
          evidence_complete: true,
          ...(settledMicroUsd !== undefined
            ? {
                settlement: {
                  output_tokens: 40,
                  settled_micro_usd: settledMicroUsd,
                },
              }
            : {}),
        },
      },
    ],
  };
}

describe("runDiagnostics settlement amount consistency", () => {
  it("accepts matching spent_micro_usd and settlement.settled_micro_usd, or omitted settlement / null spent", () => {
    expect(runDiagnostics.safeParse(makeDiagnostics("80", "80")).success).toBe(
      true,
    );
    expect(runDiagnostics.safeParse(makeDiagnostics("80")).success).toBe(true);
    expect(runDiagnostics.safeParse(makeDiagnostics(null, "80")).success).toBe(
      true,
    );
  });

  it("rejects mismatched spent_micro_usd and diagnostic.settlement.settled_micro_usd", () => {
    const parsed = runDiagnostics.safeParse(makeDiagnostics("80", "90"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["calls", 0, "diagnostic", "settlement", "settled_micro_usd"],
            message:
              "runDiagnostics call diagnostic.settlement.settled_micro_usd must match spent_micro_usd",
          }),
        ]),
      );
    }
  });
});
