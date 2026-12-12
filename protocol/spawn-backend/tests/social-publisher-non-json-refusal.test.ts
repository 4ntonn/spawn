import { describe, expect, it } from "vitest";
import { CentralLifecyclePublisher } from "../src/social/lifecycle-publisher";
import { PublisherClient, PublisherFailure } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };
const options = (reply: () => Response) => ({
  binding: { fetch: async () => reply() },
  hmacKey: HMAC_KEY,
  origin: "https://publisher.example.com",
  now: () => 1_700_000_000_000,
});
const client = (reply: () => Response) =>
  new PublisherClient({ ...options(reply), issuer: "spawn", audience: "publisher" });
async function failure(run: Promise<unknown>): Promise<PublisherFailure> {
  const caught = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(PublisherFailure);
  return caught as PublisherFailure;
}

// What an edge or the container runtime sends in place of the publisher's JSON.
const BODIES: [string, () => BodyInit | null, Record<string, string>][] = [
  ["plain text", () => "service unavailable", { "content-type": "text/plain" }],
  ["an HTML error page", () => "<html><body><h1>503</h1></body></html>", { "content-type": "text/html" }],
  ["no body", () => null, {}],
  ["an empty body", () => "", {}],
  ["truncated JSON", () => '{"error":{"code":"lifecycle_dis', { "content-type": "application/json" }],
  ["bytes that are not UTF-8", () => new Uint8Array([0x7b, 0xff, 0x7d]), {}],
];

describe("a publisher refusal whose body is not JSON keeps its status", () => {
  for (const [label, body, headers] of BODIES) {
    it(`reports 503 with ${label} as an unavailable publisher, with Retry-After and a category`, async () => {
      const reply = () => new Response(body(), { status: 503, headers: { ...headers, "retry-after": "17" } });
      for (const run of [
        () => client(reply).request(SCOPE, "/v1/posts"),
        () => new CentralLifecyclePublisher(options(reply)).request("/v1/lifecycle/status"),
      ]) {
        const error = await failure(run());
        expect({
          code: error.code,
          status: error.status,
          retryAfter: error.retryAfter,
          failureCategory: error.failureCategory,
          message: error.message,
        }).toEqual({
          code: "PUBLISHER_UNAVAILABLE",
          status: 503,
          retryAfter: "17",
          failureCategory: "unknown",
          message: "Publisher unavailable.",
        });
      }
    });
  }

  for (const status of [400, 401, 404, 409, 429, 500, 502, 504]) {
    it(`reports ${status} with a text body by its own status`, async () => {
      const error = await failure(
        client(() => new Response("upstream error", { status, headers: { "retry-after": "5" } })).request(
          SCOPE,
          "/v1/posts",
          { method: "POST", body: { text: "hello" }, key: "key_1" },
        ),
      );
      expect([error.code, error.status, error.retryAfter, error.failureCategory]).toEqual([
        "PUBLISHER_UNAVAILABLE",
        status,
        "5",
        undefined,
      ]);
    });
  }

  it("never copies the unparsed body into the error", async () => {
    const error = await failure(
      client(() => new Response("secret upstream detail", { status: 503 })).request(SCOPE, "/v1/posts"),
    );
    expect(JSON.stringify([error.code, error.message, error.failureCategory])).not.toContain("secret");
  });
});

describe("what stays an invalid or uncertain response", () => {
  it("still refuses a successful status whose body is not JSON", async () => {
    for (const status of [200, 201, 202]) {
      const error = await failure(client(() => new Response("OK", { status })).request(SCOPE, "/v1/posts"));
      expect([error.code, error.status]).toEqual(["PUBLISHER_INVALID_RESPONSE", 502]);
    }
  });

  it("still refuses a redirect, which is not a publisher refusal", async () => {
    const error = await failure(
      client(() => new Response("moved", { status: 302, headers: { location: "https://elsewhere.example/" } })).request(
        SCOPE,
        "/v1/posts",
      ),
    );
    expect([error.code, error.status]).toEqual(["PUBLISHER_INVALID_RESPONSE", 502]);
  });

  it("still reports an oversized refusal body as too large", async () => {
    const error = await failure(
      client(() => new Response(new Uint8Array(2 * 1024 * 1024 + 1), { status: 503 })).request(SCOPE, "/v1/posts"),
    );
    expect([error.code, error.status]).toEqual(["PUBLISHER_RESPONSE_TOO_LARGE", 502]);
  });

  it("still reports a refusal body that breaks mid-stream as uncertain", async () => {
    const broken = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("service un"));
          },
          pull(c) {
            c.error(new TypeError("terminated"));
          },
        }),
        { status: 503 },
      );
    const error = await failure(client(broken).request(SCOPE, "/v1/posts"));
    expect([error.code, error.status]).toEqual(["PUBLISHER_SUBMISSION_UNCERTAIN", 504]);
  });

  it("still reads the publisher's own JSON refusal", async () => {
    const reply = () =>
      new Response(JSON.stringify({ error: { code: "lifecycle_disabled", message: "Lifecycle is off." } }), {
        status: 503,
        headers: { "retry-after": "30" },
      });
    const error = await failure(client(reply).request(SCOPE, "/v1/posts"));
    expect([error.code, error.status, error.message, error.retryAfter, error.failureCategory]).toEqual([
      "lifecycle_disabled",
      503,
      "Lifecycle is off.",
      "30",
      "lifecycle_disabled",
    ]);
  });
});
