import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inspectGeneratedMediaBytes, SocialMediaError } from "../src/social/media-export";

function chunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(payload, 8);
  let crc = 0xffffffff;
  for (const byte of out.subarray(4, out.length - 4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(out.length - 4, (crc ^ 0xffffffff) >>> 0);
  return out;
}

function image(gamma: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const header = new DataView(ihdr.buffer);
  header.setUint32(0, 6);
  header.setUint32(4, 4);
  ihdr.set([8, 2], 8);
  const pixels = new Uint8Array(4 * (1 + 6 * 3));
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 6; x++) pixels.set([30 + x * 20, 40 + y * 30, 150], y * 19 + 1 + x * 3);
  }
  return Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10,
    ...chunk("IHDR", ihdr), ...chunk("gAMA", gamma),
    ...chunk("IDAT", deflateSync(pixels)), ...chunk("IEND", new Uint8Array()),
  ]);
}

describe("PNG gamma metadata compatibility", () => {
  it("measures decodable images with zero gamma as well as ordinary nonzero gamma", () => {
    // PNG 3 section 13.13 tells readers to ignore a zero gAMA value. This
    // inspector does not perform gamma correction or change the image bytes.
    for (const gamma of [0, 1, 45455, 100000]) {
      const payload = new Uint8Array(4);
      new DataView(payload.buffer).setUint32(0, gamma);
      expect(inspectGeneratedMediaBytes(image(payload))).toMatchObject({
        mime_type: "image/png", width: 6, height: 4,
      });
    }
  });

  it("still refuses a truncated gamma payload", () => {
    expect(() => inspectGeneratedMediaBytes(image(new Uint8Array(3)))).toThrow(SocialMediaError);
  });
});
