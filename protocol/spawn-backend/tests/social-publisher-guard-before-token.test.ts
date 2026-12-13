import { describe, expect, it } from "vitest";
import { PublisherClient, PublisherFailure } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };

function client(now: () => number, fetched: Request[] = []) {
  return new PublisherClient({
    binding: {
      fetch: async (request: Request) => {
        fetched.push(request);
        return new Response("{}");
      },
    },
    hmacKey: HMAC_KEY,
    issuer: "spawn",
    audience: "publisher",
    origin: "https://publisher.example.com",
    now,
  });
}

const claims = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));

describe("PublisherClient dispatch guard ordering", () => {
  it("mints the token after the guard, so a slow guard cannot dispatch an expired token", async () => {
    let now = 1_700_000_000_000;
    const fetched: Request[] = [];
    const c = client(() => now, fetched);
    await c.request(SCOPE, "/v1/posts", {
      guard: async () => {
        // A slow authority recheck: 121 seconds pass before dispatch.
        now += 121_000;
      },
    });
    expect(fetched).toHaveLength(1);
    const token = fetched[0].headers.get("authorization")!.replace("Bearer ", "");
    const dispatchedAt = Math.floor(now / 1000);
    expect(claims(token)).toMatchObject({
      iat: dispatchedAt,
      exp: dispatchedAt + 120,
    });
    expect(claims(token).exp).toBeGreaterThan(dispatchedAt);
  });

  it("a refusing guard still prevents dispatch", async () => {
    const fetched: Request[] = [];
    const c = client(() => 1_700_000_000_000, fetched);
    await expect(
      c.request(SCOPE, "/v1/posts", {
        guard: async () => {
          throw new PublisherFailure("SOCIAL_GUARD_REFUSED", 403);
        },
      }),
    ).rejects.toMatchObject({ code: "SOCIAL_GUARD_REFUSED", status: 403 });
    expect(fetched).toHaveLength(0);
  });

  it("route validation still runs before the guard", async () => {
    let guardRan = false;
    const c = client(() => 1_700_000_000_000);
    await expect(
      c.request(SCOPE, "/v1//posts", {
        guard: async () => {
          guardRan = true;
        },
      }),
    ).rejects.toMatchObject({ code: "SOCIAL_ROUTE_INVALID", status: 400 });
    expect(guardRan).toBe(false);
  });
});
