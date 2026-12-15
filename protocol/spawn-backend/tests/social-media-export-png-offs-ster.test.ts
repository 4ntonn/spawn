import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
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

function png(middle: number[][], late: number[][] = []): Uint8Array {
  const ihdr = chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  // The inspector measures structure, not the zlib stream, so one opaque
  // IDAT payload stands in for the image data.
  const idat = chunk("IDAT", [0x78, 0x9c, 0x00]);
  return Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10,
    ...ihdr,
    ...middle.flat(),
    ...idat,
    ...late.flat(),
    ...chunk("IEND", []),
  ]);
}

// oFFs: signed 4-byte x/y offsets and a unit byte (0 = pixel, 1 = micrometre).
const offs = (unit = 0) =>
  chunk("oFFs", [0xff, 0xff, 0xff, 0xfe, 0, 0, 0, 3, unit]);
// sTER: one mode byte (0 = cross-fuse, 1 = diverging-fuse).
const ster = (mode = 0) => chunk("sTER", [mode]);

describe("PNG oFFs and sTER chunks", () => {
  it("accepts well-formed oFFs and sTER chunks before IDAT", () => {
    for (const bytes of [
      png([offs(0)]),
      png([offs(1)]),
      png([ster(0)]),
      png([ster(1)]),
      png([offs(), ster()]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "image/png",
        width: 1,
        height: 1,
      });
  });

  it("rejects duplicated, misplaced or malformed oFFs and sTER chunks", () => {
    for (const bytes of [
      png([offs(), offs()]),
      png([ster(), ster()]),
      // Both chunks precede IDAT.
      png([], [offs()]),
      png([], [ster()]),
      // oFFs is nine bytes and its unit specifier is 0 or 1.
      png([chunk("oFFs", [0, 0, 0, 1, 0, 0, 0, 2])]),
      png([offs(2)]),
      // sTER is one byte and its mode is 0 or 1.
      png([chunk("sTER", [0, 0])]),
      png([ster(2)]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
