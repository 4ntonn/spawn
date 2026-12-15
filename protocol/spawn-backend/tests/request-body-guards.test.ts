import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { boundedBytes, isJsonMediaType } from "../src/external-work/request-body";

describe("external-work request-body guards", () => {
  it("rejects non-UTF-8 and malformed charset parameters in isJsonMediaType while accepting UTF-8", () => {
    expect(isJsonMediaType("application/json")).toBe(true);
    expect(isJsonMediaType("APPLICATION/JSON ; charset=utf-8")).toBe(true);
    expect(isJsonMediaType('application/json; charset="UTF-8"')).toBe(true);
    expect(isJsonMediaType("application/json; charset=utf-16")).toBe(false);
    expect(isJsonMediaType("application/json; charset=iso-8859-1")).toBe(false);
    expect(isJsonMediaType("application/json; charset=")).toBe(false);
    expect(isJsonMediaType("application/json; charset")).toBe(false);
    // A semicolon inside a quoted parameter value is not a delimiter, so
    // charset-looking text inside `note` is not a charset parameter.
    expect(isJsonMediaType('application/json; note="a;charset=iso-8859-1"')).toBe(true);
    expect(isJsonMediaType('application/json; note="a"; charset=iso-8859-1')).toBe(false);
    // Unterminated quoted strings must fail closed rather than swallowing trailing charset params.
    expect(isJsonMediaType('application/json; note="a; charset=iso-8859-1')).toBe(false);
    expect(isJsonMediaType('application/json; note="a\\')).toBe(false);
    // A malformed or repeated parameter is ambiguous: another parser may read
    // a different charset than this one, so it fails closed instead of being
    // skipped. Well-formed extra parameters still pass.
    expect(isJsonMediaType("application/json; charset=utf-8; charset=utf-8")).toBe(false);
    expect(isJsonMediaType("application/json; charset=utf-8; CHARSET=iso-8859-1")).toBe(false);
    expect(isJsonMediaType("application/json; foo bar=iso-8859-1")).toBe(false);
    expect(isJsonMediaType("application/json; =iso-8859-1")).toBe(false);
    expect(isJsonMediaType("application/json; boundary")).toBe(false);
    expect(isJsonMediaType("application/json; charset=utf-8 junk")).toBe(false);
    expect(isJsonMediaType('application/json; note="a b"; charset=utf-8')).toBe(true);
    // Empty parameter positions are valid: RFC 9110 section 5.6.6 defines
    // parameters = *( OWS ";" OWS [ parameter ] ), so the parameter after
    // each semicolon is optional (section 8.3.1 uses that production).
    // Skipping an empty slot must not skip validation of the nonempty
    // parameters around it.
    expect(isJsonMediaType("application/json;; charset=utf-8")).toBe(true);
    expect(isJsonMediaType("application/json; charset=utf-8;")).toBe(true);
    expect(isJsonMediaType("application/json;")).toBe(true);
    expect(isJsonMediaType("application/json; ; charset=utf-8")).toBe(true);
    expect(isJsonMediaType("application/json;; charset=utf-16")).toBe(false);
    expect(isJsonMediaType("application/json;; charset=utf-8; charset=utf-8")).toBe(false);
    expect(isJsonMediaType("application/json;; boundary")).toBe(false);
    // RFC 9110 OWS is SP / HTAB only: String.trim() also strips VT, FF and
    // NBSP, so those bytes padding the media type, an empty parameter slot,
    // or the charset name/value must fail closed instead of being read as
    // whitespace a conforming parser would not skip. Real OWS still passes.
    expect(isJsonMediaType("application/json\t;\tcharset\t=\tutf-8")).toBe(true);
    for (const pad of ["\u000b", "\u000c", "\u00a0"]) {
      expect(isJsonMediaType(`application/json${pad}; charset=utf-8`)).toBe(false);
      expect(isJsonMediaType(`${pad}application/json`)).toBe(false);
      expect(isJsonMediaType(`application/json;${pad}; charset=utf-8`)).toBe(false);
      expect(isJsonMediaType(`application/json; charset${pad}=utf-8`)).toBe(false);
      expect(isJsonMediaType(`application/json; charset=${pad}utf-8`)).toBe(false);
      expect(isJsonMediaType(`application/json; charset=utf-8${pad}`)).toBe(false);
    }
  });

  it("aborts and cancels immediately on a non-Uint8Array stream chunk instead of turning size into NaN", async () => {
    let reads = 0;
    let cancelled = false;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              reads += 1;
              if (reads > 5) return { done: true, value: undefined };
              return { done: false, value: "not-a-uint8array" };
            },
            async cancel() {
              cancelled = true;
            },
            releaseLock() {},
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;

    await expect(boundedBytes(req, 16)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_EXTERNAL_BODY" &&
        err.status === 422,
    );
    expect(reads).toBe(1);
    expect(cancelled).toBe(true);
  });

  it("rejects invalid max limits instead of bypassing size enforcement with NaN", async () => {
    const req = new Request("https://spawn.invalid/test", {
      method: "POST",
      body: "hello",
    });
    await expect(boundedBytes(req, Number.NaN)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_BODY_LIMIT" &&
        err.status === 500,
    );
    await expect(boundedBytes(req, -1)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_BODY_LIMIT" &&
        err.status === 500,
    );
  });

  it("maps an already-locked body stream to DomainError BODY_REQUIRED instead of leaking raw TypeError", async () => {
    const req = new Request("https://spawn.invalid/test", {
      method: "POST",
      body: "hello",
    });
    const heldReader = req.body!.getReader();
    try {
      await expect(boundedBytes(req, 16)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof DomainError &&
          err.code === "BODY_REQUIRED" &&
          err.status === 422,
      );
    } finally {
      heldReader.releaseLock();
    }
  });

  it("maps a rejecting body read to DomainError INVALID_EXTERNAL_BODY instead of leaking the raw stream error", async () => {
    let released = false;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              throw new TypeError("terminated");
            },
            async cancel() {},
            releaseLock() {
              released = true;
            },
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;

    await expect(boundedBytes(req, 16)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_EXTERNAL_BODY" &&
        err.status === 422,
    );
    expect(released).toBe(true);
  });

  it("still throws 413 EXTERNAL_BODY_TOO_LARGE even if reader.cancel() rejects on overflow", async () => {
    let released = false;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: new Uint8Array(32) };
            },
            async cancel() {
              throw new Error("cancel failed");
            },
            releaseLock() {
              released = true;
            },
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;

    let caught: unknown;
    try {
      await boundedBytes(req, 16);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).toMatchObject({
      code: "EXTERNAL_BODY_TOO_LARGE",
      status: 413,
    });
    expect(released).toBe(true);
  });

  it("enforces intrinsic Uint8Array identity and byteLength, accepts cross-realm Uint8Array, and snapshots reused buffers", async () => {
    const spoofedLength = new Uint8Array(32).fill(0x61);
    Object.defineProperty(spoofedLength, "byteLength", { value: 0 });
    const reqSpoofLen = {
      headers: new Headers(),
      body: {
        getReader() {
          let read = false;
          return {
            async read() {
              if (read) return { done: true, value: undefined };
              read = true;
              return { done: false, value: spoofedLength };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;
    await expect(boundedBytes(reqSpoofLen, 16)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "EXTERNAL_BODY_TOO_LARGE" &&
        err.status === 413,
    );

    const forgedProto = Object.setPrototypeOf(
      { byteLength: 0, length: 0 },
      Uint8Array.prototype,
    );
    const reqForged = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: forgedProto };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;
    await expect(boundedBytes(reqForged, 16)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_EXTERNAL_BODY" &&
        err.status === 422,
    );

    const crossRealm = vm.runInNewContext("new Uint8Array([123, 125])") as Uint8Array;
    const reqCrossRealm = {
      headers: new Headers(),
      body: {
        getReader() {
          let step = 0;
          return {
            async read() {
              if (step++ === 0) return { done: false, value: crossRealm };
              return { done: true, value: undefined };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;
    expect(new TextDecoder().decode(await boundedBytes(reqCrossRealm, 16))).toBe("{}");

    const shared = new Uint8Array(2);
    const reqReused = {
      headers: new Headers(),
      body: {
        getReader() {
          let step = 0;
          return {
            async read() {
              if (step === 0) {
                step += 1;
                shared.set([0x61, 0x62]);
                return { done: false, value: shared };
              }
              if (step === 1) {
                step += 1;
                shared.set([0x63, 0x64]);
                return { done: false, value: shared };
              }
              return { done: true, value: undefined };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;
    expect(new TextDecoder().decode(await boundedBytes(reqReused, 16))).toBe("abcd");
  });

  it("rejects oversized bodies promptly even when reader.cancel() never settles", async () => {
    let cancelCalled = false;
    let released = false;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: new Uint8Array(32) };
            },
            cancel() {
              cancelCalled = true;
              return new Promise<void>(() => {});
            },
            releaseLock() {
              released = true;
            },
          };
        },
      },
    } as unknown as Pick<Request, "headers" | "body">;

    await expect(boundedBytes(req, 16)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "EXTERNAL_BODY_TOO_LARGE" &&
        err.status === 413,
    );
    expect(cancelCalled).toBe(true);
    expect(released).toBe(true);
  });
});
