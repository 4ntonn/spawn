import { describe, expect, it } from "vitest";
import { circleUserJson } from "../src/external-work/circle-user-http";

describe("circleUserJson path validation", () => {
  it("rejects paths that resolve outside the w3s prefix", async () => {
    const seen: string[] = [];
    const host = {
      fetch: async (input: string) => {
        seen.push(input);
        return new Response("{}");
      },
    };
    for (const path of [
      "/v1/w3s/../admin",
      "/v1/w3s/%2e%2e/admin",
      "/v1/w3s/user/../../admin",
      "/v1/w3s/%2f..%2fadmin",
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
});
