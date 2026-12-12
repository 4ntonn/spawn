import { describe, expect, it } from "vitest";
import {
  PublisherClient,
  PublisherFailure,
  boundedJSON,
} from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };

describe("social publisher-client hardening", () => {
  it("throws PUBLISHER_SUBMISSION_UNCERTAIN (504) when signal aborts mid-stream", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"ok":true}'));
      },
      pull() {
        controller.abort();
        return new Promise(() => {});
      },
    });
    const response = new Response(stream, { status: 200 });
    await expect(boundedJSON(response, controller.signal)).rejects.toMatchObject({
      name: "Error",
      code: "PUBLISHER_SUBMISSION_UNCERTAIN",
      status: 504,
    });
  });

  it("cancels oversized response streams non-blockingly and throws PUBLISHER_RESPONSE_TOO_LARGE", async () => {
    const chunk = new Uint8Array(1024 * 1024 + 1);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 1;
        c.enqueue(chunk);
        if (sent >= 3) c.close();
      },
      cancel() {
        return new Promise(() => {});
      },
    });
    const response = new Response(stream, { status: 200 });
    const outcome = await Promise.race([
      boundedJSON(response).catch((err) => err),
      new Promise((resolve) => setTimeout(() => resolve("HUNG"), 500)),
    ]);
    expect(outcome).toBeInstanceOf(PublisherFailure);
    expect((outcome as PublisherFailure).code).toBe("PUBLISHER_RESPONSE_TOO_LARGE");
    expect((outcome as PublisherFailure).status).toBe(502);
  });

  it("throws PublisherFailure(SOCIAL_ORIGIN_UNCONFIGURED, 503) for unparseable origin", () => {
    for (const badOrigin of ["", "not-a-url", "://bad"]) {
      let caught: unknown;
      try {
        new PublisherClient({
          binding: { fetch: async () => new Response("{}") },
          hmacKey: HMAC_KEY,
          issuer: "spawn",
          audience: "publisher",
          origin: badOrigin,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PublisherFailure);
      expect((caught as PublisherFailure).code).toBe("SOCIAL_ORIGIN_UNCONFIGURED");
      expect((caught as PublisherFailure).status).toBe(503);
    }
  });

  it("ignores null or non-string error fields on non-OK publisher responses", async () => {
    const client = new PublisherClient({
      binding: {
        fetch: async () =>
          new Response(JSON.stringify({ error: { code: 42, message: null } }), {
            status: 500,
          }),
      },
      hmacKey: HMAC_KEY,
      issuer: "spawn",
      audience: "publisher",
      origin: "https://publisher.example.com",
      now: () => 1_700_000_000_000,
    });
    await expect(client.request(SCOPE, "/v1/posts")).rejects.toMatchObject({
      code: "PUBLISHER_UNAVAILABLE",
      status: 500,
      message: "Publisher unavailable.",
    });
  });

  it("falls back when a structured error code or message is whitespace-only", async () => {
    // A remote that answers { error: { code, message } } with a
    // whitespace-only field is the same shape #936 fixed in
    // remoteDomainError: whitespace is not a value, so the code falls
    // back to PUBLISHER_UNAVAILABLE and the message to the default.
    // A padded-but-real value is kept as-is, like #936 keeps " boom ".
    const cases = [
      { error: { code: "UPSTREAM_ERROR", message: "   " }, code: "UPSTREAM_ERROR", message: "Publisher unavailable." },
      { error: { code: "   ", message: "boom" }, code: "PUBLISHER_UNAVAILABLE", message: "boom" },
      { error: { code: "   ", message: "\t\n" }, code: "PUBLISHER_UNAVAILABLE", message: "Publisher unavailable." },
      { error: { code: " UPSTREAM_ERROR ", message: " boom " }, code: " UPSTREAM_ERROR ", message: " boom " },
    ];
    for (const { error, code, message } of cases) {
      const client = new PublisherClient({
        binding: {
          fetch: async () =>
            new Response(JSON.stringify({ error }), { status: 500 }),
        },
        hmacKey: HMAC_KEY,
        issuer: "spawn",
        audience: "publisher",
        origin: "https://publisher.example.com",
        now: () => 1_700_000_000_000,
      });
      await expect(client.request(SCOPE, "/v1/posts")).rejects.toMatchObject({
        code,
        status: 500,
        message,
      });
    }
  });

  it("maps mid-stream body read errors without abort to PUBLISHER_SUBMISSION_UNCERTAIN (504)", async () => {
    const makeBrokenResponse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"ok":'));
          },
          pull(c) {
            c.error(new TypeError("terminated"));
          },
        }),
        { status: 200 },
      );

    await expect(boundedJSON(makeBrokenResponse())).rejects.toMatchObject({
      code: "PUBLISHER_SUBMISSION_UNCERTAIN",
      status: 504,
    });

    const client = new PublisherClient({
      binding: { fetch: async () => makeBrokenResponse() },
      hmacKey: HMAC_KEY,
      issuer: "spawn",
      audience: "publisher",
      origin: "https://publisher.example.com",
      now: () => 1_700_000_000_000,
    });
    await expect(client.request(SCOPE, "/v1/posts")).rejects.toMatchObject({
      code: "PUBLISHER_SUBMISSION_UNCERTAIN",
      status: 504,
    });
  });

  it("maps locked response body streams to PUBLISHER_INVALID_RESPONSE (502)", async () => {
    const response = new Response('{"ok":true}', { status: 200 });
    const lock = response.body!.getReader();
    try {
      await expect(boundedJSON(response)).rejects.toMatchObject({
        code: "PUBLISHER_INVALID_RESPONSE",
        status: 502,
      });
    } finally {
      lock.releaseLock();
    }
  });
});
