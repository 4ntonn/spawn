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

// Each starts with /v1/ and the URL parser keeps it byte-identical, but the
// empty segment is not a defined route: a downstream router that merges
// slashes dispatches it to a handler other than the signed path names.
const EMPTY_SEGMENTS = ["/v1//posts", "/v1/posts//abc", "/v1/posts/abc//"];

describe("PublisherClient route", () => {
  for (const path of EMPTY_SEGMENTS) {
    it(`refuses ${JSON.stringify(path)} before signing or fetching`, async () => {
      const fetched: string[] = [];
      await expect(client(fetched).request(SCOPE, path)).rejects.toMatchObject({
        code: "SOCIAL_ROUTE_INVALID",
        status: 400,
      });
      expect(fetched).toEqual([]);
    });
  }

  it("still sends ordinary /v1/ routes, including // in the query, unchanged", async () => {
    const fetched: string[] = [];
    const publisher = client(fetched);
    for (const path of ["/v1/posts/abc", "/v1/posts/abc?cursor=a//b", "/v1/posts/abc/"])
      await publisher.request(SCOPE, path);
    expect(fetched).toEqual([
      ORIGIN + "/v1/posts/abc",
      ORIGIN + "/v1/posts/abc?cursor=a//b",
      ORIGIN + "/v1/posts/abc/",
    ]);
  });
});
