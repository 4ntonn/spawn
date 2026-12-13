import { describe, expect, it } from "vitest";
import { boundedJSON } from "../src/social/publisher-client";

describe("publisher boundedJSON strict JSON", () => {
  it("refuses duplicate object members instead of keeping the last value", async () => {
    for (const body of [
      '{"id":"post_1","status":"failed","status":"published"}',
      '{"post":{"id":"post_1","id":"post_2"}}',
      '{"id":"post_1","\\u0069d":"post_2"}',
    ]) {
      await expect(boundedJSON(new Response(body))).rejects.toMatchObject({
        code: "PUBLISHER_INVALID_RESPONSE",
        status: 502,
      });
    }
  });

  it("refuses a number JSON.parse would read as Infinity", async () => {
    await expect(
      boundedJSON(new Response('{"version":1e999}')),
    ).rejects.toMatchObject({
      code: "PUBLISHER_INVALID_RESPONSE",
      status: 502,
    });
  });

  it("still reads an honest response larger than the commissioning body cap", async () => {
    const caption = "x".repeat(200_000);
    expect(
      await boundedJSON(
        new Response(JSON.stringify({ id: "post_1", caption })),
      ),
    ).toEqual({ id: "post_1", caption });
  });
});
