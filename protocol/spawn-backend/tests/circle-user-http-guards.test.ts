import { expect, it } from "vitest";
import { DomainError } from "../src/common";
import { circleUserJson, object } from "../src/external-work/circle-user-http";

it("returns undefined from object() on revoked Proxy instead of throwing TypeError", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  expect(object(revoked.proxy)).toBeUndefined();
});

it("fails closed with 503 DomainError on null, Array, revoked Proxy, inherited, or getter-backed credentials without calling fetch", async () => {
  let fetchCalls = 0;
  const host = {
    fetch: async () => {
      fetchCalls++;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  };

  const revoked = Proxy.revocable({ apiKey: "good-key" }, {});
  revoked.revoke();
  let getterReads = 0;
  const getterCreds = {
    get apiKey() {
      return ++getterReads === 1 ? "good-key" : "swapped-key";
    },
  };
  const cases: unknown[] = [
    null,
    Object.assign([], { apiKey: "good-key" }),
    revoked.proxy,
    Object.create({ apiKey: "good-key" }),
    getterCreds,
    {
      apiKey: "good-key",
      get userToken() {
        return "good-token";
      },
    },
  ];

  for (const creds of cases) {
    await expect(
      circleUserJson(host, creds as never, "/v1/w3s/wallets/w1", "GET", "trace-1", "TEST_CODE"),
    ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "TEST_CODE" && e.status === 503);
  }
  expect(fetchCalls).toBe(0);
  expect(getterReads).toBe(0);
});

it("cancels response.body when rejecting an oversized or malformed content-length header", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const host = {
    fetch: async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", "content-length": "999999" },
      }),
  };

  await expect(
    circleUserJson(host, { apiKey: "good-key" }, "/v1/w3s/wallets/w1", "GET", "trace-1", "TEST_CODE"),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "TEST_CODE" && e.status === 503);
  expect(cancelled).toBe(true);
});
