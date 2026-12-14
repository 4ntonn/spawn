import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const u32le = (value: number) => [
  value & 0xff,
  (value >> 8) & 0xff,
  (value >> 16) & 0xff,
  (value >> 24) & 0xff,
];

function chunk(type: string, payload: number[]): number[] {
  const pad = payload.length % 2 ? [0] : [];
  return [...ascii(type), ...u32le(payload.length), ...payload, ...pad];
}

function webp(...chunks: number[][]): Uint8Array {
  const body = chunks.flat();
  return Uint8Array.from([
    ...ascii("RIFF"),
    ...u32le(body.length + 4),
    ...ascii("WEBP"),
    ...body,
  ]);
}

// 1x1 canvas; the flag byte is the only variable.
const vp8x = (flags: number) =>
  chunk("VP8X", [flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
// 1x1 lossless frame without alpha.
const vp8l = () => chunk("VP8L", [0x2f, ...u32le(0), 0]);
// 1x1 lossy key frame with a one-byte first partition.
const vp8 = () =>
  chunk("VP8 ", [0x30, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0, 0]);

const ICC = 0x20;
const ALPHA = 0x10;
const EXIF = 0x08;
const XMP = 0x04;

describe("WebP empty extended chunks", () => {
  it("accepts extended chunks that carry a payload", () => {
    for (const bytes of [
      webp(vp8x(ALPHA), chunk("ALPH", [0, 0]), vp8()),
      webp(
        vp8x(ICC | EXIF | XMP),
        chunk("ICCP", [1, 2]),
        vp8l(),
        chunk("EXIF", [3, 4]),
        chunk("XMP ", [5, 6]),
      ),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "image/webp",
        width: 1,
        height: 1,
      });
  });

  it("accepts ALPH headers naming a defined alpha encoding", () => {
    for (const alph of [[0, 0], [0x0c, 0], [0x10, 0], [0x01, 0x2f, 0]])
      expect(
        inspectGeneratedMediaBytes(webp(vp8x(ALPHA), chunk("ALPH", alph), vp8())),
      ).toMatchObject({ mime_type: "image/webp", width: 1, height: 1 });
  });

  it("rejects an ALPH header or raw plane no decoder can read", () => {
    for (const alph of [[0x40, 0], [0x02, 0], [0x20, 0], [0], [0, 0, 0], [1]])
      expect(() =>
        inspectGeneratedMediaBytes(webp(vp8x(ALPHA), chunk("ALPH", alph), vp8())),
      ).toThrow(SocialMediaError);
  });

  it("rejects a flag backed only by a zero-length chunk", () => {
    for (const bytes of [
      // Alpha declared, but the ALPH chunk holds not even its header byte.
      webp(vp8x(ALPHA), chunk("ALPH", []), vp8()),
      // An empty ICCP is not an ICC profile.
      webp(vp8x(ICC), chunk("ICCP", []), vp8l()),
      // Empty metadata chunks carry no EXIF or XMP packet.
      webp(vp8x(EXIF), vp8l(), chunk("EXIF", [])),
      webp(vp8x(XMP), vp8l(), chunk("XMP ", [])),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
