import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

function jpeg(sampling: number, quant: number): Uint8Array {
  const sof = [
    0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3,
    1, sampling, quant, 2, 0x11, 0, 3, 0x11, 0,
  ];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0];
  return Uint8Array.from([0xff, 0xd8, ...sof, ...sos, 0, 0xff, 0xd9]);
}

describe("JPEG frame component specifications", () => {
  it("rejects sampling factors outside 1..4 and unknown quant tables", () => {
    for (const [sampling, quant] of [
      [0x00, 0],
      [0x51, 0],
      [0x15, 0],
      [0x11, 4],
    ] as const)
      expect(() => inspectGeneratedMediaBytes(jpeg(sampling, quant))).toThrow(
        SocialMediaError,
      );
  });

  it("accepts in-range sampling factors and quant tables", () => {
    expect(inspectGeneratedMediaBytes(jpeg(0x22, 3))).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });
});
