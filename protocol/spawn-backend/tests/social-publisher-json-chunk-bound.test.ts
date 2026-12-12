import { describe, expect, it } from "vitest";
import { boundedJSON } from "../src/social/publisher-client";

function responseWithChunks(chunks: Uint8Array[], counter: { reads: number }) {
  let index = 0;
  return {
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
    },
  } as unknown as Response;
}

describe("publisher boundedJSON chunk bound", () => {
  it("accepts an occasional empty chunk between data chunks", async () => {
    const counter = { reads: 0 };
    const data = await boundedJSON(
      responseWithChunks(
        [new Uint8Array(0), new TextEncoder().encode('{"ok":true}')],
        counter,
      ),
    );
    expect(data).toEqual({ ok: true });
  });

  it("refuses a stream of empty chunks instead of reading it without bound", async () => {
    const counter = { reads: 0 };
    const chunks = [
      ...Array.from({ length: 70_000 }, () => new Uint8Array(0)),
      new TextEncoder().encode('{"ok":true}'),
    ];
    await expect(
      boundedJSON(responseWithChunks(chunks, counter)),
    ).rejects.toMatchObject({
      code: "PUBLISHER_RESPONSE_TOO_LARGE",
      status: 502,
    });
    expect(counter.reads).toBeLessThanOrEqual(65_538);
  });
});
