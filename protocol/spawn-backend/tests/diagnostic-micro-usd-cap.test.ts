import { describe, expect, it } from "vitest";
import { runDiagnostics } from "../../src/api/schemas";
import { modelSettlementSchema } from "../src/model-diagnostics";

const overlong = "9".repeat(31);
const atCap = "9".repeat(30);

describe("diagnostic micro_usd amount cap", () => {
  it("caps settled_micro_usd in modelSettlementSchema at 30 digits", () => {
    const valid = {
      provider_model: "openai/gpt-5",
      input_tokens: 120,
      output_tokens: 40,
      settled_micro_usd: atCap,
      pricing_version: "2026-12-01",
    };
    expect(modelSettlementSchema.safeParse(valid).success).toBe(true);
    expect(
      modelSettlementSchema.safeParse({ ...valid, settled_micro_usd: overlong })
        .success,
    ).toBe(false);
  });

  it("caps held/spent/settled micro_usd in runDiagnostics at 30 digits", () => {
    const call = (patch: Record<string, unknown>) => ({
      calls: [
        {
          call_id: "call-1",
          state: "settled" as const,
          held_micro_usd: "100",
          spent_micro_usd: "80",
          diagnostic: {
            version: 1 as const,
            evidence_complete: true,
            settlement: { output_tokens: 40, settled_micro_usd: "80" },
          },
          ...patch,
        },
      ],
    });
    expect(runDiagnostics.safeParse(call({})).success).toBe(true);
    expect(
      runDiagnostics.safeParse(call({ held_micro_usd: overlong })).success,
    ).toBe(false);
    expect(
      runDiagnostics.safeParse(call({ spent_micro_usd: overlong })).success,
    ).toBe(false);
    expect(
      runDiagnostics.safeParse(
        call({
          diagnostic: {
            version: 1 as const,
            evidence_complete: true,
            settlement: { output_tokens: 40, settled_micro_usd: overlong },
          },
        }),
      ).success,
    ).toBe(false);
  });
});
