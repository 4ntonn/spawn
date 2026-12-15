import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const segment = (marker: number, payload: number[]) => [
  0xff,
  marker,
  (payload.length + 2) >> 8,
  (payload.length + 2) & 0xff,
  ...payload,
];
// 1x1 baseline frame and a one-component scan, as in the APP0/APP2 suite.
const sof = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
const sos = segment(0xda, [1, 1, 0, 0, 63, 0]);
const jpeg = (...segments: number[][]) =>
  Uint8Array.from([
    0xff, 0xd8, ...segments.flat(), ...sof, ...sos, 0, 0xff, 0xd9,
  ]);

// An APP1 Exif segment: "Exif\0\0" then a TIFF header (byte order, 42,
// first IFD offset) and an empty IFD (entry count 0, next IFD 0).
const exif = (tiff: number[]) =>
  segment(0xe1, [...ascii("Exif\0\0"), ...tiff]);
const littleEndian = exif([
  0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]);
const bigEndian = exif([
  0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0,
]);

describe("JPEG Exif APP1 segment", () => {
  it("accepts a well-formed Exif header in either byte order", () => {
    for (const bytes of [jpeg(littleEndian), jpeg(bigEndian)])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "image/jpeg",
        width: 1,
        height: 1,
      });
    // An XMP APP1 segment is a different identifier and stays generic.
    expect(
      inspectGeneratedMediaBytes(
        jpeg(segment(0xe1, ascii("http://ns.adobe.com/xap/1.0/\0<x/>"))),
      ),
    ).toMatchObject({ mime_type: "image/jpeg" });
  });

  it("rejects an Exif segment whose TIFF header is not readable", () => {
    for (const bytes of [
      // No TIFF header at all after the identifier.
      jpeg(exif([])),
      jpeg(exif([0x49, 0x49, 42, 0])),
      // Byte order neither II nor MM.
      jpeg(exif([0x49, 0x4d, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
      // The 42 magic written for the other byte order.
      jpeg(exif([0x49, 0x49, 0, 42, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
      jpeg(exif([0x4d, 0x4d, 42, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0])),
      // First IFD offset inside the TIFF header itself.
      jpeg(exif([0x49, 0x49, 42, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
      // First IFD offset past the end of the segment.
      jpeg(exif([0x49, 0x49, 42, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
      jpeg(exif([0x4d, 0x4d, 0, 42, 0, 0, 0, 64, 0, 0, 0, 0, 0, 0])),
      // A second Exif header leaves readers two to pick from.
      jpeg(littleEndian, bigEndian),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(
        SocialMediaError,
      );
  });
});
