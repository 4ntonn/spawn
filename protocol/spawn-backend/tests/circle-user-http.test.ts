import { describe, expect, it } from "vitest";
import { circleUserJson } from "../src/external-work/circle-user-http";

describe("circleUserJson path validation", () => {
  it("rejects paths that resolve outside the w3s prefix", async () => {
    const seen: string[] = [];
    const host = {
      fetch: async (input: string) => {
        seen.push(input);
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    };
    for (const path of [
      "/v1/w3s/../admin",
      "/v1/w3s/%2e%2e/admin",
      "/v1/w3s/user/../../admin",
      "/v1/w3s/%2f..%2fadmin",
      // Encoded control/space/DEL bytes: the URL parser keeps the segment
      // intact, but a later layer that percent-decodes before routing
      // sees a control or space inside it — the same encoded bytes the
      // publisher and lifecycle route guards refuse.
      "/v1/w3s/wallets%00",
      "/v1/w3s/wallets%09",
      "/v1/w3s/wallets%20",
      "/v1/w3s/wallets%1f",
      "/v1/w3s/wallets%7f",
    ]) {
      await expect(
        circleUserJson(host as never, { apiKey: "key" }, path, "GET", "trace", "CIRCLE_TEST"),
      ).rejects.toMatchObject({ code: "CIRCLE_TEST" });
    }
    expect(seen).toEqual([]);
    await expect(
      circleUserJson(
        host as never,
        { apiKey: "key" },
        "/v1/w3s/wallets?blockchain=BASE-SEPOLIA",
        "GET",
        "trace",
        "CIRCLE_TEST",
      ),
    ).resolves.toEqual({});
    expect(seen).toEqual(["https://api.circle.com/v1/w3s/wallets?blockchain=BASE-SEPOLIA"]);
  });

  it("refuses a provider response with duplicate JSON keys instead of keeping the last value", async () => {
    const hostFor = (body: string) => ({
      fetch: async () =>
        new Response(body, { headers: { "content-type": "application/json" } }),
    });
    for (const body of [
      '{"data":{"id":"first"},"data":{"id":"second"}}',
      '{"data":{"id":"first","\\u0069d":"second"}}',
      '{"data":{"amount":1e999}}',
    ]) {
      await expect(
        circleUserJson(hostFor(body) as never, { apiKey: "key" }, "/v1/w3s/wallets", "GET", "trace", "CIRCLE_TEST"),
      ).rejects.toMatchObject({ code: "CIRCLE_TEST" });
    }
    await expect(
      circleUserJson(hostFor('{"data":{"id":"only"}}') as never, { apiKey: "key" }, "/v1/w3s/wallets", "GET", "trace", "CIRCLE_TEST"),
    ).resolves.toEqual({ data: { id: "only" } });
  });

  it("refuses a provider reply that is not declared JSON", async () => {
    // The request asks for application/json and the body is decoded as
    // strict UTF-8 JSON, but the reply's own Content-Type was never
    // checked: a 200 text/html (or a JSON type declaring a non-UTF-8
    // charset, or a malformed/repeated parameter) carrying a JSON-shaped
    // body was trusted as wallet/challenge data, the same parser
    // differential the CIMD metadata fetch refuses.
    const hostFor = (contentType?: string) => ({
      fetch: async () =>
        new Response(new TextEncoder().encode('{"data":{"id":"only"}}'), {
          headers: contentType === undefined ? {} : { "content-type": contentType },
        }),
    });
    for (const contentType of [
      undefined,
      "text/html",
      "text/plain; charset=utf-8",
      "application/json; charset=iso-8859-1",
      "application/json;; charset=iso-8859-1",
      "application/json; charset=utf-8; charset=utf-8",
    ]) {
      await expect(
        circleUserJson(hostFor(contentType) as never, { apiKey: "key" }, "/v1/w3s/wallets", "GET", "trace", "CIRCLE_TEST"),
      ).rejects.toMatchObject({ code: "CIRCLE_TEST" });
    }
    for (const contentType of [
      "application/json",
      "application/json; charset=utf-8",
      // Empty parameter positions are valid (RFC 9110 section 5.6.6:
      // parameters = *( OWS ";" OWS [ parameter ] )).
      "application/json;; charset=utf-8",
      "application/json; charset=utf-8;",
      'Application/JSON; Charset="UTF-8"',
    ]) {
      await expect(
        circleUserJson(hostFor(contentType) as never, { apiKey: "key" }, "/v1/w3s/wallets", "GET", "trace", "CIRCLE_TEST"),
      ).resolves.toEqual({ data: { id: "only" } });
    }
  });
});
