import { describe, expect, it } from "vitest";
import { circleUserJson } from "../src/external-work/circle-user-http";

function hostWithChunks(chunks: Uint8Array[], counter: { reads: number }) {
  let index = 0;
  return {
    fetch: async () =>
      ({
        status: 200,
        redirected: false,
        url: "",
        headers: new Headers({ "content-type": "application/json" }),
        body: {
          getReader() {
            return {
              async read() {
                counter.reads += 1;
                if (index >= chunks.length)
                  return { done: true, value: undefined };
                return { done: false, value: chunks[index++] };
              },
              async cancel() {},
              releaseLock() {},
            };
          },
          async cancel() {},
        },
      }) as unknown as Response,
  };
}

describe("circleUserJson chunk bound", () => {
  it("accepts an occasional empty chunk between data chunks", async () => {
    const counter = { reads: 0 };
    const host = hostWithChunks(
      [new Uint8Array(0), new TextEncoder().encode("{}")],
      counter,
    );
    await expect(
      circleUserJson(
        host as never,
        { apiKey: "key" },
        "/v1/w3s/wallets",
        "GET",
        "trace",
        "CIRCLE_TEST",
      ),
    ).resolves.toEqual({});
  });

  it("refuses a stream of empty chunks instead of spinning until the deadline", async () => {
    const counter = { reads: 0 };
    const host = hostWithChunks(
      [
        ...Array.from({ length: 40_000 }, () => new Uint8Array(0)),
        new TextEncoder().encode("{}"),
      ],
      counter,
    );
    await expect(
      circleUserJson(
        host as never,
        { apiKey: "key" },
        "/v1/w3s/wallets",
        "GET",
        "trace",
        "CIRCLE_TEST",
      ),
    ).rejects.toMatchObject({ code: "CIRCLE_TEST" });
    // At most MAX_RESPONSE_BYTES + 1 chunks can carry a body within the
    // byte cap; the reader must stop there.
    expect(counter.reads).toBeLessThanOrEqual(32_770);
  });
});
