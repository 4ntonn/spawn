import { describe, expect, it } from "vitest";
import { jsonBody } from "../src/http";

const post = (body: BodyInit, contentType = "application/json") =>
  new Request("https://example.test/", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
    // Node requires duplex for a stream body; the cast keeps the test typed.
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);

describe("jsonBody bounded read", () => {
  it("refuses a body over the cap with BODY_TOO_LARGE", async () => {
    const big = JSON.stringify({ pad: "x".repeat(131072) });
    await expect(jsonBody(post(big))).rejects.toMatchObject({
      code: "BODY_TOO_LARGE",
      status: 413,
    });
  });

  it("stops an endless chunked body at the cap instead of reading it whole", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(65536).fill(0x20));
      },
    });
    await expect(jsonBody(post(stream))).rejects.toMatchObject({
      code: "BODY_TOO_LARGE",
      status: 413,
    });
    expect(pulls).toBeLessThan(10);
  });

  it("refuses invalid UTF-8 inside a string instead of repairing it", async () => {
    const bytes = new Uint8Array([
      0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
    ]);
    await expect(jsonBody(post(bytes))).rejects.toMatchObject({
      code: "INVALID_JSON",
      status: 400,
    });
  });

  it("refuses a non-UTF-8 charset it would not actually decode as", async () => {
    await expect(
      jsonBody(post('{"ok":true}', "application/json; charset=latin1")),
    ).rejects.toMatchObject({ code: "JSON_REQUIRED", status: 415 });
  });

  it("still parses an ordinary JSON body", async () => {
    await expect(jsonBody(post('{"ok":true}'))).resolves.toEqual({ ok: true });
  });
});
