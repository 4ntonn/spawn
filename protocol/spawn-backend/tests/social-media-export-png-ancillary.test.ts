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

const palette = (entries: number) =>
  chunk("PLTE", Array.from({ length: entries * 3 }, (_, i) => i & 0xff));
const gama = () => chunk("gAMA", [0, 0, 0xb1, 0x8f]);
const phys = () => chunk("pHYs", [0, 0, 0x0e, 0xc4, 0, 0, 0x0e, 0xc4, 1]);

describe("PNG singleton ancillary chunks", () => {
  it("accepts well-formed, well-placed singleton ancillary chunks", () => {
    for (const bytes of [
      png(2, 8, [gama(), chunk("sRGB", [0]), phys()]),
      png(2, 8, [chunk("cHRM", Array(32).fill(0)), chunk("sBIT", [5, 6, 5])]),
      png(3, 8, [gama(), palette(2), chunk("bKGD", [1]), chunk("hIST", [0, 1, 0, 2])]),
      png(2, 8, [palette(1), chunk("bKGD", [0, 1, 0, 2, 0, 3])]),
      png(0, 8, [chunk("bKGD", [0, 7]), chunk("tIME", [0x07, 0xe8, 12, 12, 12, 0, 0])]),
      png(0, 8, [chunk("tIME", [0x07, 0xe8, 2, 29, 0, 0, 0])]),
      png(6, 8, [chunk("iCCP", [0x69, 0x63, 0x63, 0, 0, 0x78, 0x9c])]),
      // iCCP profile names follow the PNG keyword rule: printable
      // Latin-1, single internal spaces only.
      png(6, 8, [chunk("iCCP", [0x6d, 0x79, 0x20, 0x70, 0, 0, 0x78, 0x9c])]),
      png(6, 8, [chunk("iCCP", [0x63, 0x61, 0x66, 0xe9, 0, 0, 0x78, 0x9c])]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "image/png",
        width: 1,
        height: 1,
      });
  });

  it("rejects duplicated singleton ancillary chunks", () => {
    for (const bytes of [
      png(2, 8, [gama(), gama()]),
      png(2, 8, [phys(), phys()]),
      png(2, 8, [chunk("sRGB", [0]), chunk("sRGB", [1])]),
      png(0, 8, [
        chunk("tIME", [0x07, 0xe8, 1, 1, 0, 0, 0]),
        chunk("tIME", [0x07, 0xe8, 1, 2, 0, 0, 0]),
      ]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });

  it("rejects singleton ancillary chunks with the wrong length or field values", () => {
    for (const bytes of [
      png(2, 8, [chunk("gAMA", [0, 0, 1])]),
      png(2, 8, [chunk("cHRM", Array(31).fill(0))]),
      // sRGB rendering intent is 0..3.
      png(2, 8, [chunk("sRGB", [4])]),
      // sBIT for RGB is three bytes, each 1..bit depth.
      png(2, 8, [chunk("sBIT", [8, 8])]),
      png(2, 8, [chunk("sBIT", [8, 9, 8])]),
      png(2, 8, [chunk("sBIT", [8, 0, 8])]),
      // pHYs is nine bytes and its unit specifier is 0 or 1.
      png(2, 8, [chunk("pHYs", [0, 0, 0, 1, 0, 0, 0, 1, 2])]),
      // tIME fields are a real calendar time (second 60 is a leap second).
      png(0, 8, [chunk("tIME", [0x07, 0xe8, 13, 1, 0, 0, 0])]),
      png(0, 8, [chunk("tIME", [0x07, 0xe8, 1, 1, 24, 0, 0])]),
      // The day must exist in that month of that year: February 31,
      // February 29 in a non-leap year and April 31 are not dates.
      png(0, 8, [chunk("tIME", [0x07, 0xe9, 2, 31, 0, 0, 0])]),
      png(0, 8, [chunk("tIME", [0x07, 0xe9, 2, 29, 0, 0, 0])]),
      png(0, 8, [chunk("tIME", [0x07, 0xe9, 4, 31, 0, 0, 0])]),
      // iCCP profile name: no control/DEL/NBSP bytes, no leading,
      // trailing or consecutive spaces.
      png(6, 8, [chunk("iCCP", [0x01, 0x69, 0, 0, 0x78, 0x9c])]),
      png(6, 8, [chunk("iCCP", [0x7f, 0x69, 0, 0, 0x78, 0x9c])]),
      png(6, 8, [chunk("iCCP", [0xa0, 0x69, 0, 0, 0x78, 0x9c])]),
      png(6, 8, [chunk("iCCP", [0x20, 0x69, 0x63, 0x63, 0, 0, 0x78, 0x9c])]),
      png(6, 8, [chunk("iCCP", [0x69, 0x63, 0x63, 0x20, 0, 0, 0x78, 0x9c])]),
      png(6, 8, [chunk("iCCP", [0x6d, 0x79, 0x20, 0x20, 0x70, 0, 0, 0x78, 0x9c])]),
      // bKGD length follows the colour type; a palette index must exist.
      png(3, 8, [palette(2), chunk("bKGD", [2])]),
      png(2, 8, [chunk("bKGD", [0, 1])]),
      // hIST needs a palette and one 2-byte count per palette entry.
      png(2, 8, [chunk("hIST", [0, 1])]),
      png(3, 8, [palette(2), chunk("hIST", [0, 1])]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });

  it("rejects colour chunks placed after PLTE or after IDAT", () => {
    for (const bytes of [
      // gAMA/cHRM/sRGB/iCCP/sBIT precede PLTE (and IDAT).
      png(3, 8, [palette(2), gama()]),
      png(3, 8, [palette(2), chunk("sRGB", [0])]),
      // bKGD/hIST follow PLTE but precede IDAT; pHYs precedes IDAT.
      png(3, 8, [chunk("hIST", [0, 1, 0, 2]), palette(2)]),
      // Truecolour suggested palette: bKGD before PLTE is still misplaced.
      png(2, 8, [chunk("bKGD", [0, 1, 0, 2, 0, 3]), palette(1)]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
    // gAMA after IDAT: build by hand, since png() puts IDAT last.
    const ihdr = chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    const afterData = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10,
      ...ihdr,
      ...chunk("IDAT", [0x78, 0x9c, 0x00]),
      ...gama(),
      ...chunk("IEND", []),
    ]);
    expect(() => inspectGeneratedMediaBytes(afterData)).toThrow(SocialMediaError);
  });
});
