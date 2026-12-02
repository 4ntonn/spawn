import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  commissioningJsonBody,
  parseCommissioningJson,
} from "../src/commissioning/raw-json";

function expectDomainError(fn: () => unknown, code: string, status: number): void {
  try {
    fn();
    expect.unreachable(`Expected DomainError(${code}, ${status})`);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    expect((error as DomainError).status).toBe(status);
  }
}

async function expectAsyncDomainError(
  fn: () => Promise<unknown>,
  code: string,
  status: number,
): Promise<void> {
  try {
    await fn();
    expect.unreachable(`Expected DomainError(${code}, ${status})`);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    expect((error as DomainError).status).toBe(status);
  }
}

describe("commissioning raw-json depth boundary and valueless charset guards", () => {
  it("rejects empty arrays and objects nested beyond MAX_DEPTH (64)", () => {
    const emptyArray65 = "[".repeat(65) + "]".repeat(65);
    const emptyObject65 = '{"a":'.repeat(64) + "{}" + "}".repeat(64);
    expectDomainError(() => parseCommissioningJson(emptyArray65), "INVALID_JSON", 400);
    expectDomainError(() => parseCommissioningJson(emptyObject65), "INVALID_JSON", 400);
  });

  it("rejects valueless charset parameters in Content-Type with JSON_REQUIRED (415)", async () => {
    for (const badCt of [
      "application/json; charset",
      "application/json; CHARSET",
      "application/json; charset=utf-8; charset",
    ]) {
      const req = new Request("https://fixture.invalid/commission", {
        method: "POST",
        headers: { "content-type": badCt },
        body: '{"ok":true}',
      });
      await expectAsyncDomainError(() => commissioningJsonBody(req), "JSON_REQUIRED", 415);
    }
  });

  it("still accepts depth-64 nested containers with or without leaf values", () => {
    const emptyArray64 = "[".repeat(64) + "]".repeat(64);
    const scalarArray64 = "[".repeat(64) + "1" + "]".repeat(64);
    const emptyObject64 = '{"a":'.repeat(63) + "{}" + "}".repeat(63);
    expect(parseCommissioningJson(emptyArray64)).toBeDefined();
    expect(parseCommissioningJson(scalarArray64)).toBeDefined();
    expect(parseCommissioningJson(emptyObject64)).toBeDefined();
  });
});
