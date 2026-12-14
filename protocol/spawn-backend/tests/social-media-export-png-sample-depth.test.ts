import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
} from "../src/social/media-export";

// PNG chunk CRC-32 (ISO/IEC 15948), table-driven like the inspector's.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, initial) => {
  let value = initial;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function chunk(type: string, payload: number[]): number[] {
  const body = [...[...type].map((char) => char.charCodeAt(0)), ...payload];
  let crc = 0xffffffff;
  for (const byte of body)
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  const length = payload.length;
  return [
    length >>> 24, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff,
    ...body,
    crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff,
  ];
}

function png(color: number, depth: number, middle: number[][]): Uint8Array {
  const ihdr = chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, depth, color, 0, 0, 0]);
  // The inspector measures structure, not the zlib stream, so one opaque
  // IDAT payload stands in for the image data.
  const idat = chunk("IDAT", [0x78, 0x9c, 0x00]);
  return Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10,
    ...ihdr,
    ...middle.flat(),
    ...idat,
    ...chunk("IEND", []),
  ]);
}

const sample = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const palette = (entries: number) =>
  chunk("PLTE", Array.from({ length: entries * 3 }, (_, i) => i & 0xff));

describe("PNG tRNS/bKGD sample values and the IHDR bit depth", () => {
  it("accepts sample values at the bit-depth maximum", () => {
    for (const bytes of [
      // Colour type 0 at depth 1: grey samples run 0..1.
      png(0, 1, [chunk("tRNS", sample(1))]),
      png(0, 1, [chunk("bKGD", sample(1))]),
      // Colour type 2 at depth 8: RGB samples run 0..255.
      png(2, 8, [chunk("tRNS", [...sample(255), ...sample(0), ...sample(7)])]),
      png(2, 8, [chunk("bKGD", [...sample(255), ...sample(0), ...sample(7)])]),
      // Depth 16 admits the whole 2-byte sample.
      png(0, 16, [chunk("tRNS", sample(65_535))]),
      png(6, 16, [chunk("bKGD", [...sample(65_535), ...sample(0), ...sample(7)])]),
      // Palette tRNS alpha bytes and the bKGD palette index are not
      // samples, so the bit depth does not bound them.
      png(3, 1, [palette(2), chunk("tRNS", [0, 255])]),
      png(3, 1, [palette(2), chunk("bKGD", [1])]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "image/png",
        width: 1,
        height: 1,
      });
  });

  it("accepts tRNS samples with unused high bits set", () => {
    for (const bytes of [
      // PNG3 requires a decoder to mask unused bits before interpretation.
      png(0, 1, [chunk("tRNS", sample(2))]),
      // The low byte names the sample in an eight-bit image.
      png(2, 8, [chunk("tRNS", [...sample(256), ...sample(0), ...sample(0)])]),
      png(2, 8, [chunk("tRNS", [...sample(0), ...sample(0), ...sample(65_535)])]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({ mime_type: "image/png", width: 1, height: 1 });
  });

  it("accepts bKGD samples with unused high bits set", () => {
    for (const bytes of [
      png(0, 1, [chunk("bKGD", sample(2))]),
      png(2, 8, [chunk("bKGD", [...sample(0), ...sample(256), ...sample(0)])]),
      // Grey+alpha and RGBA carry no tRNS, but their bKGD samples are
      // interpreted after masking the unused high bits.
      png(4, 8, [chunk("bKGD", sample(256))]),
      png(6, 8, [chunk("bKGD", [...sample(0), ...sample(0), ...sample(256)])]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({ mime_type: "image/png", width: 1, height: 1 });
  });
});
