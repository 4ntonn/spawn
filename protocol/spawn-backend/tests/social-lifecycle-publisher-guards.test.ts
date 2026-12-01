import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { CentralLifecyclePublisher } from "../src/social/lifecycle-publisher";

const VALID_HMAC_KEY = Buffer.alloc(32, 7).toString("base64url");

function makeBinding() {
  let calls = 0;
  const binding = {
    async fetch() {
      calls++;
      return Response.json({ ok: true }, { status: 200 });
    },
  };
  return { binding, getCalls: () => calls };
}

describe("CentralLifecyclePublisher guards", () => {
  it("rejects non-canonical, non-https, or malformed origins in constructor", () => {
    const { binding } = makeBinding();
    for (const badOrigin of [
      "",
      "not-a-url",
      "http://publisher.invalid",
      "https://publisher.invalid/",
      "https://publisher.invalid/prefix",
      "https://user:pass@publisher.invalid",
      "https://publisher.invalid?x=1",
    ]) {
      let caught: unknown;
      try {
        new CentralLifecyclePublisher({
          binding,
          hmacKey: VALID_HMAC_KEY,
          origin: badOrigin,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("LIFECYCLE_SERVICE_ORIGIN_INVALID");
      expect((caught as DomainError).status).toBe(422);
    }
  });

  it("rejects percent-encoded traversal/slashes, control bytes, malformed percent sequences, and double slashes", async () => {
    const { binding, getCalls } = makeBinding();
    const client = new CentralLifecyclePublisher({
      binding,
      hmacKey: VALID_HMAC_KEY,
      origin: "https://publisher.invalid",
    });

    for (const badPath of [
      "/v1/lifecycle/%2e%2e%2fadmin",
      "/v1/lifecycle/%2e%2e%2Fadmin",
      "/v1/lifecycle/%2e%2e%5cadmin",
      "/v1/lifecycle/%2e%2e%5Cadmin",
      "/v1/lifecycle/draft%00",
      "/v1/lifecycle/draft%1f",
      "/v1/lifecycle/draft%7f",
      "/v1/lifecycle/%ZZ",
      "/v1/lifecycle/%",
      "/v1/lifecycle//admin",
    ]) {
      let caught: unknown;
      try {
        await client.request(badPath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("LIFECYCLE_SERVICE_ROUTE_INVALID");
      expect((caught as DomainError).status).toBe(403);
    }
    expect(getCalls()).toBe(0);
  });

  it("allows valid lifecycle paths including encoded colons and query parameters", async () => {
    const { binding, getCalls } = makeBinding();
    const client = new CentralLifecyclePublisher({
      binding,
      hmacKey: VALID_HMAC_KEY,
      origin: "https://publisher.invalid",
    });

    const res = await client.request(
      `/v1/lifecycle/receipts/sha256%3A${"a".repeat(64)}?request_hash=${"b".repeat(64)}`,
    );
    expect(res.status).toBe(200);
    expect(getCalls()).toBe(1);
  });
});
