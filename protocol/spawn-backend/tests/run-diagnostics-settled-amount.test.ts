import { describe, expect, it } from "vitest";
import { runDiagnostics } from "../../src/api/schemas";

const call = (patch: Record<string, unknown>) => ({
  calls: [
    {
      call_id: "call-1",
      state: "settled" as const,
      held_micro_usd: "100",
      spent_micro_usd: "80",
      diagnostic: { version: 1 as const, evidence_complete: true },
      ...patch,
    },
  ],
});
const settlement = { output_tokens: 40, settled_micro_usd: "80" };

describe("runDiagnostics settled amount", () => {
  it("accepts a settled call naming its amount in either spelling", () => {
    expect(runDiagnostics.safeParse(call({})).success).toBe(true);
    expect(
      runDiagnostics.safeParse(
        call({
          spent_micro_usd: null,
          diagnostic: { version: 1, evidence_complete: true, settlement },
        }),
      ).success,
    ).toBe(true);
    expect(
      runDiagnostics.safeParse(
        call({ state: "reserved", spent_micro_usd: null }),
      ).success,
    ).toBe(true);
  });

  it("refuses a settled call naming no amount, and a settlement before settlement", () => {
    expect(
      runDiagnostics.safeParse(call({ spent_micro_usd: null })).success,
    ).toBe(false);
    for (const state of ["reserved", "dispatched", "outcome_unknown", "released"]) {
      expect(
        runDiagnostics.safeParse(
          call({
            state,
            spent_micro_usd: null,
            diagnostic: { version: 1, evidence_complete: true, settlement },
          }),
        ).success,
        state,
      ).toBe(false);
    }
  });
});
