import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { CentralLifecyclePublisher } from "../src/social/lifecycle-publisher";

const VALID_HMAC_KEY = Buffer.alloc(32, 7).toString("base64url");

function makeClient() {
  let calls = 0;
  const binding = {
    async fetch() {
      calls++;
      return Response.json({ ok: true }, { status: 200 });
    },
  };
  const client = new CentralLifecyclePublisher({
    binding,
    hmacKey: VALID_HMAC_KEY,
    origin: "https://publisher.invalid",
  });
  return { client, getCalls: () => calls };
}

describe("CentralLifecyclePublisher extended route guards", () => {
  it("rejects percent-encoded query/fragment delimiters, double-encoded traversal, C1 controls, and malformed query escapes", async () => {
    const { client, getCalls } = makeClient();
    for (const badPath of [
      "/v1/lifecycle/receipts%23admin",
      "/v1/lifecycle/receipts%3fadmin=1",
      "/v1/lifecycle/receipts%3Fadmin=1",
      "/v1/lifecycle/%252e%252e%252fadmin",
      "/v1/lifecycle/draft\u0085next",
      "/v1/lifecycle/draft%c2%85next",
      "/v1/lifecycle/receipts?id=%ZZ",
      "/v1/lifecycle/receipts?id=%00",
    ]) {
      let caught: unknown;
      try {
        await client.request(badPath);
      } catch (err) {
        caught = err;
      }
      expect(caught, badPath).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code, badPath).toBe(
        "LIFECYCLE_SERVICE_ROUTE_INVALID",
      );
      expect((caught as DomainError).status, badPath).toBe(403);
    }
    expect(getCalls()).toBe(0);
  });

  it("still accepts legitimate lifecycle routes with encoded colons and valid query parameters", async () => {
    const { client, getCalls } = makeClient();
    const res = await client.request(
      `/v1/lifecycle/receipts/sha256%3A${"b".repeat(64)}?request_hash=${"c".repeat(64)}`,
    );
    expect(res.status).toBe(200);
    expect(getCalls()).toBe(1);
  });
});
