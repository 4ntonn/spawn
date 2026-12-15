import { describe, expect, it } from "vitest";
import { diagnosticSchema, initialDiagnostic } from "../src/model-diagnostics";

describe("model diagnostic content facts", () => {
  it("refuses finish, reasoning, content-size and output-json facts beside no observed provider response", () => {
    const observed = {
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: true,
      provider_response_observed: true,
    };
    for (const fact of [
      { response_finish_reason: "stop" as const },
      { response_reasoning_tokens: 12 },
      { response_content_utf8_bytes: 34 },
      { output_json_state: "parsed" as const },
      {
        output_json_error: {
          category: "syntax" as const,
          offset_utf16: 3,
        },
      },
    ]) {
      expect(diagnosticSchema.safeParse({ ...initialDiagnostic(), ...fact }).success).toBe(false);
      expect(diagnosticSchema.safeParse({ ...observed, ...fact }).success).toBe(true);
      expect(diagnosticSchema.safeParse({ ...initialDiagnostic(true), ...fact }).success).toBe(true);
    }
    expect(diagnosticSchema.safeParse(initialDiagnostic()).success).toBe(true);
  });
});
