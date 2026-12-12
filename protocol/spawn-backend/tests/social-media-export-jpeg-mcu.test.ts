import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// A 16x16 three-component baseline JPEG written by libjpeg-turbo's `cjpeg`
// (4:2:0: luma sampled 2x2, both chroma components 1x1) with one
// interleaved scan over all three components.
const BASELINE = Uint8Array.from(
  atob(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDE/wCPr/rv/wCjP/sv5/XrBRU//H1/13/9Gf8A2X8/r1x/h+n5f8D8vTb7r/d/8H/pP/2v/pP+H4f/2Q==",
  ),
  (c) => c.charCodeAt(0),
);

/** Rewrite the sampling-factor byte (H high nibble, V low) of each frame
 * component. The SOF segment's components start 10 bytes after its marker. */
function withSampling(...sampling: number[]): Uint8Array {
  const bytes = BASELINE.slice();
  let sof = 2;
  while (bytes[sof + 1] !== 0xc0)
    sof += 2 + ((bytes[sof + 2] << 8) | bytes[sof + 3]);
  expect(bytes[sof + 9]).toBe(sampling.length);
  sampling.forEach((value, i) => (bytes[sof + 11 + 3 * i] = value));
  return bytes;
}

// One component sampled 4x4 coded in its own (non-interleaved) scan.
function grayscale(sampling: number): Uint8Array {
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, sampling, 0,
    0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0,
    0, 0xff, 0xd9,
  ]);
}

describe("JPEG interleaved scan MCU size", () => {
  it("accepts the 4:2:0 file libjpeg-turbo writes", () => {
    expect(inspectGeneratedMediaBytes(BASELINE)).toMatchObject({
      mime_type: "image/jpeg",
      width: 16,
      height: 16,
    });
  });

  it("rejects an interleaved scan with more than 10 data units per MCU", () => {
    for (const sampling of [
      [0x22, 0x22, 0x22], // 4 + 4 + 4 = 12
      [0x33, 0x11, 0x11], // 9 + 1 + 1 = 11
      [0x44, 0x11, 0x11], // 16 + 1 + 1 = 18
    ])
      expect(() =>
        inspectGeneratedMediaBytes(withSampling(...sampling)),
      ).toThrow(SocialMediaError);
  });

  it("accepts MCUs of up to 10 data units and single-component scans", () => {
    for (const sampling of [
      [0x42, 0x11, 0x11], // 8 + 1 + 1 = 10
      [0x22, 0x21, 0x21], // 4 + 2 + 2 = 8
    ])
      expect(
        inspectGeneratedMediaBytes(withSampling(...sampling)),
      ).toMatchObject({ mime_type: "image/jpeg" });
    // A non-interleaved scan codes one data unit per MCU whatever the
    // component's sampling factors.
    expect(inspectGeneratedMediaBytes(grayscale(0x44))).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });
});
