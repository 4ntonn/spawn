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

  it("refuses facts respelled through a legacy null below an explicit false", () => {
    // Explicit never-invoked, downstream flags legacy-null.
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(true),
      gateway_invoked: false,
      http_status: 200,
      usage_valid: true,
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(true),
      gateway_invoked: false,
      identity_match: true,
    }).success).toBe(false);
    // Gateway response not observed, provider flag legacy-null.
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(true),
      gateway_invoked: true,
      gateway_response_observed: false,
      usage_valid: true,
      provider_request_id_hash: HASH,
    }).success).toBe(false);
  });

  it("refuses a parsed gateway error beside no observed response", () => {
    const gateway_error = {
      format: "cloudflare_errors" as const, code: 429,
      message_hint: "rate_limit" as const, body_state: "json" as const,
    };
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: false,
      gateway_error,
    }).success).toBe(false);
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: true,
      gateway_error,
    }).success).toBe(true);
    // Transport-only states need no observed body.
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(),
      gateway_invoked: true,
      gateway_response_observed: false,
      gateway_error: { ...gateway_error, body_state: "timeout" as const },
    }).success).toBe(true);
    // Legacy nulls keep their meaning.
    expect(diagnosticSchema.safeParse({
      ...initialDiagnostic(true),
      gateway_error,
    }).success).toBe(true);
  });
});
