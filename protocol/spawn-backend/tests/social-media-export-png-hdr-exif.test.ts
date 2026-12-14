import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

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

const u16 = (value: number) => [value >>> 8, value & 0xff];
const u32 = (value: number) => [
  value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff,
];

function png(middle: number[][], afterData: number[][] = []): Uint8Array {
  return Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10,
    ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    ...middle.flat(),
    ...chunk("IDAT", [0x78, 0x9c, 0x00]),
    ...afterData.flat(),
    ...chunk("IEND", []),
  ]);
}

const cicp = (payload = [9, 16, 0, 1]) => chunk("cICP", payload);
// BT.2020 primaries + D65 white (x50000), 1000 / 0.0001 cd/m2 luminance.
const mdcv = (payload = [
  ...[35400, 14600, 8500, 39850, 6550, 2300, 15635, 16450].flatMap(u16),
  ...u32(10_000_000), ...u32(1),
]) => chunk("mDCV", payload);
const clli = (payload = [...u32(10_000_000), ...u32(4_000_000)]) =>
  chunk("cLLI", payload);
// Little-endian TIFF header: "II", 42, first IFD at offset 8, empty IFD.
const exif = (payload = [0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]) =>
  chunk("eXIf", payload);
const palette = () => chunk("PLTE", [0, 0, 0]);

describe("PNG HDR and EXIF ancillary chunks", () => {
  it("accepts well-formed, well-placed cICP/mDCV/cLLI/eXIf chunks", () => {
    for (const bytes of [
      png([cicp(), mdcv(), clli(), exif()]),
      png([cicp([1, 13, 0, 0])]),
      png([clli([...u32(0), ...u32(0)])]),
      // Big-endian TIFF header: "MM", 42, first IFD at offset 8.
      png([exif([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0])]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "image/png",
        width: 1,
        height: 1,
      });
  });

  it("rejects duplicated or misplaced HDR/EXIF chunks", () => {
    for (const bytes of [
      png([cicp(), cicp()]),
      png([mdcv(), mdcv()]),
      png([clli(), clli()]),
      png([exif(), exif()]),
      // cICP/mDCV/cLLI precede PLTE and IDAT; eXIf precedes IDAT.
      png([palette(), cicp()]),
      png([palette(), mdcv()]),
      png([palette(), clli()]),
      png([], [cicp()]),
      png([], [mdcv()]),
      png([], [clli()]),
      png([], [exif()]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(
        SocialMediaError,
      );
  });

  it("rejects legacy colour chunks beside cICP in either order", () => {
    const legacy = [
      chunk("gAMA", [0, 0, 0xb1, 0x8f]),
      chunk("cHRM", Array(32).fill(0)),
      chunk("sRGB", [0]),
      chunk("iCCP", [0x69, 0, 0, 0x78]),
    ];
    for (const colour of legacy)
      for (const bytes of [png([cicp(), colour]), png([colour, cicp()])])
        expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(
          SocialMediaError,
        );
    expect(
      inspectGeneratedMediaBytes(png([cicp(), chunk("sBIT", [8, 8, 8])])),
    ).toMatchObject({ mime_type: "image/png", width: 1, height: 1 });
  });

  it("rejects truncated or oversized HDR chunks", () => {
    for (const bytes of [
      png([cicp([9, 16, 0])]),
      png([cicp([9, 16, 0, 1, 0])]),
      png([mdcv(Array(23).fill(0))]),
      png([mdcv(Array(25).fill(0))]),
      png([clli(Array(7).fill(0))]),
      png([clli(Array(9).fill(0))]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(
        SocialMediaError,
      );
  });

  it("rejects undefined cICP fields and out-of-range mDCV chromaticities", () => {
    for (const bytes of [
      // Matrix coefficients shall be 0 (RGB) and the range flag 0 or 1.
      png([cicp([9, 16, 1, 1])]),
      png([cicp([9, 16, 0, 2])]),
      // Chromaticities are stored x50000, so 50001 exceeds 1.0.
      png([mdcv([...u16(50001), ...Array(22).fill(0)])]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(
        SocialMediaError,
      );
  });

  it("rejects eXIf payloads without a TIFF header inside the chunk", () => {
    for (const bytes of [
      png([exif([])]),
      png([exif([0x49, 0x49, 42, 0, 8, 0, 0])]),
      // Bad byte-order mark, bad magic, and an IFD offset past the chunk.
      png([exif([0x49, 0x4d, 42, 0, 8, 0, 0, 0, 0, 0])]),
      png([exif([0x49, 0x49, 43, 0, 8, 0, 0, 0, 0, 0])]),
      png([exif([0x4d, 0x4d, 0, 43, 0, 0, 0, 8, 0, 0])]),
      png([exif([0x49, 0x49, 42, 0, 0xff, 0, 0, 0, 0, 0])]),
      png([exif([0x49, 0x49, 42, 0, 4, 0, 0, 0, 0, 0])]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(
        SocialMediaError,
      );
  });
});
