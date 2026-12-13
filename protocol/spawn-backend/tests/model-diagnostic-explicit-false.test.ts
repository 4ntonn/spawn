import { describe, expect, it } from "vitest";
import {
  diagnosticSchema, initialDiagnostic,
} from "../src/model-diagnostics";

const HASH = `sha256:${"a".repeat(64)}`;

describe("model diagnostic explicit-false contradictions", () => {
  it("keeps initial, legacy and observed diagnostics", () => {
    expect(diagnosticSchema.safeParse(initialDiagnostic()).success).toBe(true);
    expect(diagnosticSchema.safeParse(initialDiagnostic(true)).success).toBe(true);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: true,
      provider_response_observed: true,
      http_status: 200,
      response_kind: "json_object",
      usage_valid: true,
      identity_match: true,
      provider_request_id_hash: HASH,
    }).success).toBe(true);
    // Legacy nulls keep their meaning beside downstream facts.
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(true),
      usage_valid: false,
    }).success).toBe(true);
  });

  it("refuses a provider response the gateway never made", () => {
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      provider_response_observed: true,
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      provider_response_observed: true,
    }).success).toBe(false);
  });

  it("refuses response facts beside an explicit not-observed", () => {
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      http_status: 502,
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      response_kind: "http_error",
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: true,
      usage_valid: true,
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: true,
      identity_match: false,
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: true,
      provider_request_id_hash: HASH,
    }).success).toBe(false);
  });
});
