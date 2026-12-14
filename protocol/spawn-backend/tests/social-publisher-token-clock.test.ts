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

describe("PublisherClient token clock", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1_700_000_000_000.5, 8.64e15 + 1]) {
    it(`refuses to sign a token when the clock reads ${bad}`, async () => {
      const fetched: Request[] = [];
      const c = client(() => bad, fetched);
      await expect(c.token(SCOPE)).rejects.toSatisfy(
        (err) =>
          err instanceof PublisherFailure &&
          err.code === "SOCIAL_CLOCK_INVALID" &&
          err.status === 500,
      );
      await expect(c.request(SCOPE, "/v1/posts")).rejects.toMatchObject({
        code: "SOCIAL_CLOCK_INVALID",
        status: 500,
      });
      expect(fetched).toHaveLength(0);
    });
  }

  it("still signs iat, nbf and exp from a valid clock", async () => {
    const fetched: Request[] = [];
    const c = client(() => 1_700_000_000_999, fetched);
    expect(claims(await c.token(SCOPE))).toMatchObject({
      tenant_id: "project_1",
      sub: "owner_1",
      iat: 1_700_000_000,
      nbf: 1_700_000_000,
      exp: 1_700_000_120,
    });
    await c.request(SCOPE, "/v1/posts");
    expect(fetched).toHaveLength(1);
  });

  it("refuses with 500 SOCIAL_CLOCK_INVALID when the clock throws during token signing", async () => {
    const fetched: Request[] = [];
    const c = client(() => {
      throw new Error("clock unavailable");
    }, fetched);
    await expect(c.token(SCOPE)).rejects.toSatisfy(
      (err) =>
        err instanceof PublisherFailure &&
        err.code === "SOCIAL_CLOCK_INVALID" &&
        err.status === 500,
    );
    expect(fetched).toHaveLength(0);
  });

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1_700_000_000_000.5, 8.64e15 + 1]) {
    it(`refuses guarded dispatch when the post-guard clock reads ${bad}`, async () => {
      const fetched: Request[] = [];
      let calls = 0;
      const c = client(() => {
        calls += 1;
        return calls === 1 ? 1_700_000_000_000 : bad;
      }, fetched);
      await expect(
        c.request(SCOPE, "/v1/posts", { guard: async () => {} }),
      ).rejects.toSatisfy(
        (err) =>
          err instanceof PublisherFailure &&
          err.code === "SOCIAL_CLOCK_INVALID" &&
          err.status === 500,
      );
      expect(fetched).toHaveLength(0);
    });
  }

  it("refuses guarded dispatch with 500 SOCIAL_CLOCK_INVALID when the post-guard clock throws", async () => {
    const fetched: Request[] = [];
    let calls = 0;
    const c = client(() => {
      calls += 1;
      if (calls === 1) return 1_700_000_000_000;
      throw new Error("clock unavailable");
    }, fetched);
    await expect(
      c.request(SCOPE, "/v1/posts", { guard: async () => {} }),
    ).rejects.toSatisfy(
      (err) =>
        err instanceof PublisherFailure &&
        err.code === "SOCIAL_CLOCK_INVALID" &&
        err.status === 500,
    );
    expect(fetched).toHaveLength(0);
  });
});
