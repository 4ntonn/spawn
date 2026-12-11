import { describe, expect, it } from "vitest";
import {
  boundedCreatorStream,
  creatorBytesDigest,
} from "../src/core/creator-media-policy";

describe("boundedCreatorStream empty chunks", () => {
  it("rejects a zero-length chunk instead of forwarding it forever", async () => {
    const payload = new TextEncoder().encode("hello");
    let pulls = 0;
    // A source that only ever yields empty chunks: byte count never grows,
    // so the size cap and the completion digest are never reached.
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(0));
      },
    });
    const bounded = boundedCreatorStream(source, {
      bytes: payload.length,
      sha256: creatorBytesDigest(payload),
    });
    await expect(new Response(bounded.stream).arrayBuffer()).rejects.toMatchObject({
      code: "CREATOR_UPLOAD_INTEGRITY_FAILED",
      status: 422,
    });
    expect(bounded.complete()).toBe(false);
    expect(pulls).toBeLessThan(10);
  });

  it("still forwards a normal chunked upload byte for byte", async () => {
    const payload = new TextEncoder().encode("hello world");
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 5));
        controller.enqueue(payload.subarray(5));
        controller.close();
      },
    });
    const bounded = boundedCreatorStream(source, {
      bytes: payload.length,
      sha256: creatorBytesDigest(payload),
    });
    const received = new Uint8Array(await new Response(bounded.stream).arrayBuffer());
    expect(received).toEqual(payload);
    expect(bounded.complete()).toBe(true);
  });
});
