import { describe, expect, it } from "vitest";
import { PublisherClient } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };

// The whitespace-only fallback for a structured publisher error exists,
// but trim() does not strip blank-rendering characters: a code/message
// made only of zero-width, braille-blank, NEL, interlinear-annotation or
// Egyptian-format characters passed as a real (invisible) error.
describe("social publisher blank-rendering structured error", () => {
  it("falls back when code or message renders as nothing", async () => {
    const cases = [
      { error: { code: "\u200b", message: "boom" }, code: "PUBLISHER_UNAVAILABLE", message: "boom" },
      { error: { code: "UPSTREAM_ERROR", message: "\u2800" }, code: "UPSTREAM_ERROR", message: "Publisher unavailable." },
      { error: { code: "\u0085", message: "\uFFF9" }, code: "PUBLISHER_UNAVAILABLE", message: "Publisher unavailable." },
      { error: { code: "\u{13430}", message: "\u{1343f}" }, code: "PUBLISHER_UNAVAILABLE", message: "Publisher unavailable." },
    ];
    for (const { error, code, message } of cases) {
      const client = new PublisherClient({
        binding: {
          fetch: async () =>
            new Response(JSON.stringify({ error }), { status: 500 }),
        },
        hmacKey: HMAC_KEY,
        issuer: "spawn",
        audience: "publisher",
        origin: "https://publisher.example.com",
        now: () => 1_700_000_000_000,
      });
      await expect(client.request(SCOPE, "/v1/posts")).rejects.toMatchObject({
        code,
        status: 500,
        message,
      });
    }
  });

  it("keeps visible code/message carrying a joiner", async () => {
    const client = new PublisherClient({
      binding: {
        fetch: async () =>
          new Response(
            JSON.stringify({ error: { code: "UPSTREAM\u200d_ERROR", message: "boom" } }),
            { status: 500 },
          ),
      },
      hmacKey: HMAC_KEY,
      issuer: "spawn",
      audience: "publisher",
      origin: "https://publisher.example.com",
      now: () => 1_700_000_000_000,
    });
    await expect(client.request(SCOPE, "/v1/posts")).rejects.toMatchObject({
      code: "UPSTREAM\u200d_ERROR",
      message: "boom",
    });
  });
});
