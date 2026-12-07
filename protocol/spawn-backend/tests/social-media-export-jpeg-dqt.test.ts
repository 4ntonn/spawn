import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

function segment(marker: number, payload: number[]): number[] {
  const length = payload.length + 2;
  return [0xff, marker, length >> 8, length & 255, ...payload];
}
const sof = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
const sos = segment(0xda, [1, 1, 0, 0, 63, 0]);
function jpeg(...segments: number[][]): Uint8Array {
  return Uint8Array.from([
    0xff, 0xd8, ...segments.flat(), ...sof, ...sos, 0x00, 0xff, 0xd9,
  ]);
}
const table = (id: number, precision = 0) =>
  segment(0xdb, [(precision << 4) | id, ...Array(64 * (precision + 1)).fill(16)]);

describe("JPEG quantization table segments", () => {
  it("rejects empty, truncated, and out-of-range DQT segments", () => {
    expect(() => inspectGeneratedMediaBytes(jpeg(segment(0xdb, [])))).toThrow(
      SocialMediaError,
    );
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(segment(0xdb, [0, 16, 16]))),
    ).toThrow(SocialMediaError);
    expect(() => inspectGeneratedMediaBytes(jpeg(table(4)))).toThrow(
      SocialMediaError,
    );
    expect(() => inspectGeneratedMediaBytes(jpeg(table(0, 2)))).toThrow(
      SocialMediaError,
    );
  });

  it("accepts 8-bit and 16-bit quantization tables", () => {
    expect(inspectGeneratedMediaBytes(jpeg(table(0), table(1, 1)))).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });
});
