import { describe, expect, it } from "vitest";
import { commissioningJsonBody } from "../src/commissioning/raw-json";

describe("commissioningJsonBody empty chunks", () => {
  it("rejects an empty chunk instead of reading empty chunks forever", async () => {
    let pulls = 0;
    let cancelCalled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        // MAX_BYTES bounds bytes, not chunk count: empty chunks never
        // advance the total, so without the guard this stream is read
        // without limit before the valid body ever arrives.
        if (pulls <= 5000) controller.enqueue(new Uint8Array(0));
        else if (pulls === 5001)
          controller.enqueue(new TextEncoder().encode("{}"));
        else controller.close();
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const req = new Request("https://fixture.invalid/commission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    await expect(commissioningJsonBody(req)).rejects.toMatchObject({
      code: "INVALID_JSON",
      status: 400,
    });
    expect(cancelCalled).toBe(true);
    expect(pulls).toBeLessThan(5000);
  });

  it("still accepts a body delivered in non-empty chunks", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":'));
        controller.enqueue(new TextEncoder().encode("1}"));
        controller.close();
      },
    });
    const req = new Request("https://fixture.invalid/commission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    await expect(commissioningJsonBody(req)).resolves.toEqual({ a: 1 });
  });
});
