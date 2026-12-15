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
      'application/json; note="a b"; charset=utf-8',
      // Empty parameter positions are valid: RFC 9110 section 5.6.6
      // allows *( OWS ";" OWS [ parameter ] ), so a doubled, trailing,
      // or whitespace-only slot is skipped, while every nonempty
      // parameter below is still validated in full.
      "application/json;; charset=utf-8",
      "application/json; charset=utf-8;",
      "application/json;",
      "application/json; ; charset=utf-8",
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
      'application/json; note="a; charset=iso-8859-1',
      'application/json; note="a\\',
      // A malformed or repeated parameter is ambiguous: another parser
      // may read a different charset than this one, so it fails closed
      // instead of being silently skipped (the external-work copy of
      // this check, isJsonMediaType, refuses the same shapes in #1977).
      "application/json; charset=utf-8; charset=utf-8",
      "application/json; charset=utf-8; CHARSET=iso-8859-1",
      "application/json; foo bar=iso-8859-1",
      "application/json; =iso-8859-1",
      "application/json; boundary",
      "application/json; charset=utf-8 junk",
      // An empty slot does not excuse a nonempty malformed parameter.
      "application/json;; charset=iso-8859-1",
      "application/json; boundary;",
      // OWS is SP / HTAB only (RFC 9110 section 5.6.3): VT, FF and NBSP
      // padding is not whitespace, however String.trim() treats it, so the
      // commissioning copy refuses it like isJsonMediaType does.
      "application/json\u000b; charset=utf-8",
      "application/json\u000c; charset=utf-8",
      "application/json\u00a0; charset=utf-8",
      "application/json;\u00a0; charset=utf-8",
      "application/json; charset\u00a0=utf-8",
      "application/json; charset=\u00a0utf-8",
    ]) {
      const req = new Request("https://fixture.invalid/commission", {
        method: "POST",
        headers: { "content-type": badCt },
        body: '{"ok":true}',
      });
      await expectAsyncDomainError(() => commissioningJsonBody(req), "JSON_REQUIRED", 415);
    }
  });

  it("rejects a Content-Encoding header instead of decoding the body as plain JSON", async () => {
    // boundedBytes (external-work) refuses any Content-Encoding; this
    // reader duplicated its media-type check but not that one, so a body
    // labelled gzip yet sent as plain JSON was accepted as if unencoded.
    for (const encoding of ["gzip", "br", "identity"]) {
      const req = new Request("https://fixture.invalid/commission", {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": encoding },
        body: '{"ok":true}',
      });
      await expectAsyncDomainError(
        () => commissioningJsonBody(req),
        "ENCODED_BODY_REJECTED",
        415,
      );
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

  it("rejects non-Uint8Array chunks and spoofed byteLength getters instead of bypassing MAX_BYTES", async () => {
    const oversized = new Uint8Array(131073).fill(0x20);
    oversized[0] = 0x7b;
    oversized[131072] = 0x7d;
    Object.defineProperty(oversized, "byteLength", { value: 0 });
    const reqSpoof = {
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        getReader() {
          let read = false;
          return {
            async read() {
              if (read) return { done: true, value: undefined };
              read = true;
              return { done: false, value: oversized };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } as unknown as Request;
    await expectAsyncDomainError(() => commissioningJsonBody(reqSpoof), "BODY_TOO_LARGE", 413);

    const reqNanChunk = {
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: { byteLength: Number.NaN } };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } as unknown as Request;
    await expectAsyncDomainError(() => commissioningJsonBody(reqNanChunk), "INVALID_JSON", 400);
  });
});
