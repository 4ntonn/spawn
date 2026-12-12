import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

function jpeg(
  selectors: number[],
  tableSelectors: number[] = [],
  frame = 0xc0,
): Uint8Array {
  const sof = [
    0xff, frame, 0, 17, 8, 0, 1, 0, 1, 3,
    1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
  ];
  const sos = [
    0xff, 0xda, 0, 6 + 2 * selectors.length, selectors.length,
    ...selectors.flatMap((id, i) => [id, tableSelectors[i] ?? 0]),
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

  it("rejects scan table selectors naming tables that cannot exist", () => {
    // Each selector byte packs the DC table id (high nibble) and the
    // AC table id (low nibble); DHT table identifiers run 0 to 3, so
    // a nibble above 3 names a table no DHT segment could define.
    expect(() => inspectGeneratedMediaBytes(jpeg([1], [0x40]))).toThrow(
      SocialMediaError,
    );
    expect(() => inspectGeneratedMediaBytes(jpeg([1], [0x04]))).toThrow(
      SocialMediaError,
    );
    expect(() => inspectGeneratedMediaBytes(jpeg([1, 2], [0x00, 0xff]))).toThrow(
      SocialMediaError,
    );
  });

  it("rejects baseline scan table selectors above 1", () => {
    // ITU-T T.81 Table B.3 limits a baseline (SOF0) scan's Td/Ta to
    // 0 or 1 each; 2 and 3 are only legal in extended frames.
    expect(() => inspectGeneratedMediaBytes(jpeg([1], [0x20]))).toThrow(
      SocialMediaError,
    );
    expect(() => inspectGeneratedMediaBytes(jpeg([1], [0x02]))).toThrow(
      SocialMediaError,
    );
  });

  it("accepts selectors naming frame components", () => {
    expect(inspectGeneratedMediaBytes(jpeg([1, 2], [0x11, 0x10]))).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
    // The same selector byte above the baseline limit is legal in an
    // extended sequential (SOF1) frame, up to table id 3.
    expect(
      inspectGeneratedMediaBytes(jpeg([1, 2], [0x33, 0x21], 0xc1)),
    ).toMatchObject({ mime_type: "image/jpeg", width: 1, height: 1 });
  });
});
