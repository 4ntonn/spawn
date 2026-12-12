import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  hashResearchPreregistration,
  validateResearchExperimentRecord,
  validateResearchPreregistration,
} from "../src/core/research-experiment-record";

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe(code);
  expect((caught as DomainError).status).toBe(status);
}

describe("research-experiment-record DomainError normalization", () => {
  it("reports top-level functions and symbols as non-JSON in both validators", () => {
    for (const value of [() => {}, Symbol("record")]) {
      expectDomainError(() => validateResearchPreregistration(value), "RESEARCH_RECORD_NOT_JSON", 422);
      expectDomainError(() => validateResearchExperimentRecord(value), "RESEARCH_RECORD_NOT_JSON", 422);
    }
  });

  it("raises 422 RESEARCH_PREREGISTRATION_INVALID instead of ZodError on invalid preregistrations", () => {
    for (const invalid of [null, {}, { version: 1 }, "not-an-object"]) {
      expectDomainError(
        () => validateResearchPreregistration(invalid),
        "RESEARCH_PREREGISTRATION_INVALID",
        422,
      );
      expectDomainError(
        () => hashResearchPreregistration(invalid),
        "RESEARCH_PREREGISTRATION_INVALID",
        422,
      );
    }
  });

  it("raises 422 RESEARCH_RECORD_INVALID instead of ZodError on invalid experiment records", () => {
    for (const invalid of [null, {}, { preregistration: {} }, 42]) {
      expectDomainError(
        () => validateResearchExperimentRecord(invalid),
        "RESEARCH_RECORD_INVALID",
        422,
      );
    }
  });
});
