import { describe, expect, it } from "vitest";
import { PublisherClient } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };
const ORIGIN = "https://publisher.example.com";

function client(fetched: string[]) {
  return new PublisherClient({
    binding: {
      fetch: async (request: Request) => {
        fetched.push(request.url);
        return new Response("{}");
      },
    },
    hmacKey: HMAC_KEY,
    issuer: "spawn",
    audience: "publisher",
    origin: ORIGIN,
    now: () => 1_700_000_000_000,
  });
}

// Each of these starts with /v1/ and contains no "..", "#" or "\", and the
// URL parser keeps the segment intact — but percent-decoded it reads as a
// separator (or control/space byte) that carries the path outside /v1/.
const ESCAPES = [
  "/v1/%2e%2e%2fadmin",
  "/v1/%2E%2E%5Cadmin",
  "/v1/posts/%2e%2e%5cadmin",
  "/v1/posts/%00",
  "/v1/posts/a%20b",
  "/v1/posts/a%2Fb",
  // Double-encoded separators: %25 is the encoded %, so a downstream router
  // that decodes twice reads these as ../, / and ? — the lifecycle guard
  // refuses them, and this guard claims to refuse the same bytes.
  "/v1/posts/%252e%252e/admin",
  "/v1/posts/%252fadmin",
  "/v1/posts/%253fadmin",
  "/v1/posts/a%3fb",
];

describe("PublisherClient route", () => {
  for (const path of ESCAPES) {
    it(`refuses ${JSON.stringify(path)} before signing or fetching`, async () => {
      const fetched: string[] = [];
      await expect(client(fetched).request(SCOPE, path)).rejects.toMatchObject({
        code: "SOCIAL_ROUTE_INVALID",
        status: 400,
      });
      expect(fetched).toEqual([]);
    });
  }

  it("still sends ordinary /v1/ routes unchanged", async () => {
    const fetched: string[] = [];
    const publisher = client(fetched);
    for (const path of [
      "/v1/posts/abc",
      "/v1/posts/abc?cursor=2",
      "/v1/posts/a%2eb",
      "/v1/posts/caf%C3%A9",
      "/v1/posts/abc?cursor=a%2Fb",
      "/v1/posts/abc/",
    ])
      await publisher.request(SCOPE, path);
    expect(fetched).toEqual([
      ORIGIN + "/v1/posts/abc",
      ORIGIN + "/v1/posts/abc?cursor=2",
      ORIGIN + "/v1/posts/a%2eb",
      ORIGIN + "/v1/posts/caf%C3%A9",
      ORIGIN + "/v1/posts/abc?cursor=a%2Fb",
      ORIGIN + "/v1/posts/abc/",
    ]);
  });
});
