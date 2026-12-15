import { describe, expect, it } from "vitest";
import { PublisherClient } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };

function makeClient(fetchImpl: (request: Request) => Promise<Response>) {
  return new PublisherClient({
    binding: { fetch: fetchImpl },
    hmacKey: HMAC_KEY,
    issuer: "spawn",
    audience: "publisher",
    origin: "https://publisher.example.com",
    now: () => 1_700_000_000_000,
  });
}

describe("social publisher request body serialization", () => {
  it("refuses a body that can never be sent instead of reporting an uncertain submission", async () => {
    let dispatched = 0;
    const client = makeClient(async () => {
      dispatched += 1;
      return new Response("{}");
    });
    const circular: Record<string, unknown> = { title: "post" };
    circular.self = circular;
    for (const body of [circular, { amount: 1n }, () => "post"]) {
      await expect(
        client.request(SCOPE, "/v1/posts", { method: "POST", body }),
      ).rejects.toMatchObject({ code: "SOCIAL_BODY_INVALID", status: 400 });
    }
    // A body on a GET (the default method) is refused by the Request
    // constructor; that is a local refusal, not an uncertain submission.
    await expect(
      client.request(SCOPE, "/v1/posts", { body: { title: "post" } }),
    ).rejects.toMatchObject({ code: "SOCIAL_BODY_INVALID", status: 400 });
    await expect(
      client.request(SCOPE, "/v1/posts", {
        method: "head",
        body: { title: "post" },
      }),
    ).rejects.toMatchObject({ code: "SOCIAL_BODY_INVALID", status: 400 });
    expect(dispatched).toBe(0);
  });

  it("dispatches the bytes serialized before the guard, not later mutations", async () => {
    let sentBody = "";
    const client = makeClient(async (request) => {
      sentBody = await request.text();
      return new Response(JSON.stringify({ ok: true }));
    });
    const body = { title: "original" };
    const result = await client.request(SCOPE, "/v1/posts", {
      method: "POST",
      body,
      guard: async () => {
        body.title = "mutated";
      },
    });
    expect(result.status).toBe(200);
    expect(JSON.parse(sentBody)).toEqual({ title: "original" });
  });
});
