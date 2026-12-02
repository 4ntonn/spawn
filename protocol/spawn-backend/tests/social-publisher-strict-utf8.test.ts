import { describe, expect, it } from "vitest";
import { boundedJSON, PublisherClient } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };

// {"post_id":"post_<bytes>_1"}
const body = (bytes: number[]): Uint8Array<ArrayBuffer> =>
  new Uint8Array([
    ...Buffer.from('{"post_id":"post_'),
    ...bytes,
    ...Buffer.from('_1"}'),
  ]);
const INVALID = [[0xff], [0xc3], [0xed, 0xa0, 0x80], [0xc0, 0xaf], [0xf4, 0x90, 0x80, 0x80]];

function client(bytes: Uint8Array<ArrayBuffer>) {
  return new PublisherClient({
    binding: { fetch: async () => new Response(bytes) },
    hmacKey: HMAC_KEY,
    issuer: "spawn",
    audience: "publisher",
    origin: "https://publisher.example.com",
    now: () => 1_700_000_000_000,
  });
}

describe("publisher responses must be valid UTF-8", () => {
  for (const bytes of INVALID) {
    const hex = Buffer.from(bytes).toString("hex");
    it(`refuses a response body containing ${hex} as PUBLISHER_INVALID_RESPONSE`, async () => {
      await expect(boundedJSON(new Response(body(bytes)))).rejects.toMatchObject({
        code: "PUBLISHER_INVALID_RESPONSE",
        status: 502,
      });
      await expect(client(body(bytes)).request(SCOPE, "/v1/posts")).rejects.toMatchObject({
        code: "PUBLISHER_INVALID_RESPONSE",
        status: 502,
      });
    });
  }

  it("still reads valid UTF-8, including non-ASCII text and a leading byte-order mark", async () => {
    const accented = [...Buffer.from("café")];
    expect(await boundedJSON(new Response(body(accented)))).toEqual({ post_id: "post_café_1" });
    expect(
      await boundedJSON(new Response(new Uint8Array([0xef, 0xbb, 0xbf, ...body([0x61])]))),
    ).toEqual({ post_id: "post_a_1" });
    const { data, status } = await client(body(accented)).request(SCOPE, "/v1/posts");
    expect({ data, status }).toEqual({ data: { post_id: "post_café_1" }, status: 200 });
  });
});
