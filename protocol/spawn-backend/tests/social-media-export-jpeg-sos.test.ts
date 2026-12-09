import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

function jpeg(selectors: number[]): Uint8Array {
  const sof = [
    0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3,
    1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
  ];
  const sos = [
    0xff, 0xda, 0, 6 + 2 * selectors.length, selectors.length,
    ...selectors.flatMap((id) => [id, 0]),
    0, 63, 0,
  ];
  return Uint8Array.from([0xff, 0xd8, ...sof, ...sos, 0, 0xff, 0xd9]);
}

describe("JPEG scan component selectors", () => {
  it("rejects unknown or duplicated selectors", () => {
    expect(() => inspectGeneratedMediaBytes(jpeg([9, 9]))).toThrow(
      SocialMediaError,
    );
    expect(() => inspectGeneratedMediaBytes(jpeg([1, 1]))).toThrow(
      SocialMediaError,
    );
  });

  it("accepts selectors naming frame components", () => {
    expect(inspectGeneratedMediaBytes(jpeg([1, 2]))).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });
});
