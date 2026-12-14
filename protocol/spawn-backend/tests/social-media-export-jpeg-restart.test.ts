import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

function segment(marker: number, payload: number[]): number[] {
  const length = payload.length + 2;
  return [0xff, marker, length >> 8, length & 0xff, ...payload];
}

function jpeg(entropy: number[], restartInterval?: number, frame = 0xc0): Uint8Array {
  const sof = segment(frame, [8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
  const sos = segment(0xda, [1, 1, 0, 0, 63, 0]);
  const dri =
    restartInterval === undefined
      ? []
      : segment(0xdd, [restartInterval >> 8, restartInterval & 0xff]);
  return Uint8Array.from([0xff, 0xd8, ...dri, ...sof, ...sos, ...entropy, 0xff, 0xd9]);
}

const restart = (index: number) => [0x11, 0xff, 0xd0 + index];

describe("JPEG restart markers", () => {
  it("rejects a restart marker with no restart interval", () => {
    // No DRI segment at all, and a DRI that disables restarting (Ri = 0),
    // both leave the scan without the resynchronisation points an RST
    // marker claims to be (ITU-T T.81 Annex B.2.1).
    expect(() => inspectGeneratedMediaBytes(jpeg(restart(0)))).toThrow(
      SocialMediaError,
    );
    expect(() => inspectGeneratedMediaBytes(jpeg(restart(0), 0))).toThrow(
      SocialMediaError,
    );
  });

  it("rejects restart markers out of sequence", () => {
    expect(() => inspectGeneratedMediaBytes(jpeg(restart(1), 4))).toThrow(
      SocialMediaError,
    );
    expect(
      () => inspectGeneratedMediaBytes(jpeg([...restart(0), ...restart(0)], 4)),
    ).toThrow(SocialMediaError);
    expect(
      () => inspectGeneratedMediaBytes(jpeg([...restart(0), ...restart(2)], 4)),
    ).toThrow(SocialMediaError);
  });

  it("accepts a full RST0-RST7 cycle that wraps, and a scan with none", () => {
    const cycle = [0, 1, 2, 3, 4, 5, 6, 7, 0].flatMap(restart);
    expect(inspectGeneratedMediaBytes(jpeg(cycle, 4))).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
    // The interval alone does not oblige a marker the inspector can count:
    // how many MCUs the entropy data holds is the decoder's business.
    expect(inspectGeneratedMediaBytes(jpeg([0x11], 4))).toMatchObject({
      mime_type: "image/jpeg",
    });
    expect(inspectGeneratedMediaBytes(jpeg([0x11, 0xff, 0x00]))).toMatchObject({
      mime_type: "image/jpeg",
    });
  });

  it("restarts the RST sequence at each progressive scan", () => {
    const sof = segment(0xc2, [8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
    const dcScan = segment(0xda, [1, 1, 0, 0, 0, 0]);
    const bytes = Uint8Array.from([
      0xff, 0xd8, ...segment(0xdd, [0, 4]), ...sof,
      ...dcScan, ...restart(0),
      ...dcScan, ...restart(0), 0xff, 0xd9,
    ]);
    expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
      mime_type: "image/jpeg",
    });
  });
});
