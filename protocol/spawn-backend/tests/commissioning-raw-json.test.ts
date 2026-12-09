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

describe("commissioning raw-json guards", () => {
  it("rejects non-string inputs in parseCommissioningJson with DomainError INVALID_JSON", () => {
    for (const bad of [null, undefined, 42, {}, []]) {
      expectDomainError(
        () => parseCommissioningJson(bad as unknown as string),
        "INVALID_JSON",
        400,
      );
    }
  });

  it("rejects non-UTF-8 Content-Type charset parameters while allowing UTF-8 labels and bare application/json", async () => {
    for (const ct of [
      "application/json",
      "application/json; charset=utf-8",
      "application/json; charset=utf8",
      "application/json; Charset=UTF8",
      "application/json; charset=unicode-1-1-utf-8",
      'application/json; charset="UTF-8"',
      "application/json; version=1; charset=utf-8",
      'application/json; note="a;charset=iso-8859-1"; charset=utf-8',
    ]) {
      const req = new Request("https://fixture.invalid/commission", {
        method: "POST",
        headers: { "content-type": ct },
        body: '{"ok":true}',
      });
      expect(await commissioningJsonBody(req)).toEqual({ ok: true });
    }

    for (const badCt of [
      "application/json; charset=iso-8859-1",
      "application/json; charset=utf-16",
      "application/json; charset=us-ascii",
      'application/json; charset="latin1"',
      "application/json; charset=",
      'application/json; charset=""',
      "application/json; charset='utf-8'",
      'application/json; charset="utf-8',
    ]) {
      const req = new Request("https://fixture.invalid/commission", {
        method: "POST",
        headers: { "content-type": badCt },
        body: '{"ok":true}',
      });
      await expectAsyncDomainError(() => commissioningJsonBody(req), "JSON_REQUIRED", 415);
    }
  });

  it("wraps already-consumed or locked request bodies as DomainError INVALID_JSON", async () => {
    const req = new Request("https://fixture.invalid/commission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    await req.text();
    await expectAsyncDomainError(() => commissioningJsonBody(req), "INVALID_JSON", 400);
  });

  it("rejects oversized bodies promptly even when stream cancel() never settles", async () => {
    let cancelCalled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(131073));
      },
      cancel() {
        cancelCalled = true;
        return new Promise<void>(() => {});
      },
    });
    const req = new Request("https://fixture.invalid/commission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    await expectAsyncDomainError(() => commissioningJsonBody(req), "BODY_TOO_LARGE", 413);
    expect(cancelCalled).toBe(true);
  });
});
