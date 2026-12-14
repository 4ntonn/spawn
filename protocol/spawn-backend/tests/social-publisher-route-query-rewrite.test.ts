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

// The pathname guard already refuses routes the URL parser resolves to a
// different path. The query had no such check: the parser strips tab/CR/LF
// anywhere in the URL and replaces a lone surrogate with U+FFFD, so each of
// these would silently dispatch a different query than the caller named
// (e.g. ?cursor=abcd for ?cursor=ab\tcd).
const REWRITTEN = [
  "/v1/posts?cursor=ab\tcd",
  "/v1/posts?cursor=ab\rcd",
  "/v1/posts?cursor=ab\ncd",
  "/v1/posts?cursor=ab\ud800cd",
  "/v1/posts?cursor=ab\udc00cd",
  "/v1/posts/ab\tcd",
];

describe("PublisherClient route query rewriting", () => {
  for (const path of REWRITTEN) {
    it(`refuses ${JSON.stringify(path)} before signing or fetching`, async () => {
      const fetched: string[] = [];
      await expect(client(fetched).request(SCOPE, path)).rejects.toMatchObject({
        code: "SOCIAL_ROUTE_INVALID",
        status: 400,
      });
      expect(fetched).toEqual([]);
    });
  }

  it("still sends ordinary routes and encoded query values unchanged", async () => {
    const fetched: string[] = [];
    const publisher = client(fetched);
    for (const path of [
      "/v1/posts/abc",
      "/v1/posts/abc?cursor=2",
      "/v1/posts/abc?cursor=a%2Fb",
      "/v1/posts/abc?cursor=a%09b",
    ])
      await publisher.request(SCOPE, path);
    expect(fetched).toEqual([
      ORIGIN + "/v1/posts/abc",
      ORIGIN + "/v1/posts/abc?cursor=2",
      ORIGIN + "/v1/posts/abc?cursor=a%2Fb",
      ORIGIN + "/v1/posts/abc?cursor=a%09b",
    ]);
  });
});
