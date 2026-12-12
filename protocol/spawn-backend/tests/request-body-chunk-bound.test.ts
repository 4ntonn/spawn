import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { boundedBytes } from "../src/external-work/request-body";

function requestWithChunks(chunks: Uint8Array[], counter: { reads: number }) {
  let index = 0;
  return {
    headers: new Headers(),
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
  } as unknown as Pick<Request, "headers" | "body">;
}

describe("boundedBytes chunk bound", () => {
  it("accepts an occasional empty chunk between data chunks", async () => {
    const counter = { reads: 0 };
    const bytes = await boundedBytes(
      requestWithChunks(
        [new Uint8Array(0), new TextEncoder().encode("{}")],
        counter,
      ),
      16,
    );
    expect(new TextDecoder().decode(bytes)).toBe("{}");
  });

  it("refuses a stream of empty chunks instead of reading it without bound", async () => {
    const counter = { reads: 0 };
    const chunks = [
      ...Array.from({ length: 100 }, () => new Uint8Array(0)),
      new TextEncoder().encode("{}"),
    ];
    await expect(
      boundedBytes(requestWithChunks(chunks, counter), 16),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_EXTERNAL_BODY" &&
        err.status === 422,
    );
    // At most max + 1 chunks can carry a body within the byte cap; the
    // reader must stop there rather than draining every empty chunk.
    expect(counter.reads).toBeLessThanOrEqual(18);
  });
});
