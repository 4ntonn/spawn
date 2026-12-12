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
// One Huffman table: class/id byte, 16 count bytes, then sum(counts) symbols.
const dht = (first: number, counts: number[], symbols: number[]) =>
  segment(0xc4, [first, ...counts, ...symbols]);
const twoSymbols = [0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

describe("JPEG Huffman, arithmetic-conditioning, and restart-interval segments", () => {
  it("rejects Huffman tables whose counts do not match the payload", () => {
    // Counts say 2 symbols but the payload carries 5.
    expect(() =>
      inspectGeneratedMediaBytes(
        jpeg(dht(0x00, twoSymbols, [0x00, 0x01, 0x02, 0x03, 0x04])),
      ),
    ).toThrow(SocialMediaError);
    // Counts say 5 symbols but the payload carries only 2.
    expect(() =>
      inspectGeneratedMediaBytes(
        jpeg(
          dht(
            0x00,
            [0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0],
            [0x00, 0x01],
          ),
        ),
      ),
    ).toThrow(SocialMediaError);
    // Truncated table: fewer than 16 count bytes.
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(dht(0x00, [0, 1], [0x00]))),
    ).toThrow(SocialMediaError);
  });

  it("rejects Huffman tables with an impossible class or identifier", () => {
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(dht(0xff, twoSymbols, [0x00, 0x01]))),
    ).toThrow(SocialMediaError);
    // Class 2 does not exist (only DC 0 / AC 1).
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(dht(0x20, twoSymbols, [0x00, 0x01]))),
    ).toThrow(SocialMediaError);
    // Table identifier above 3.
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(dht(0x04, twoSymbols, [0x00, 0x01]))),
    ).toThrow(SocialMediaError);
  });

  it("rejects Huffman tables no decoder could use", () => {
    // No symbols at all: the table defines no code.
    expect(() =>
      inspectGeneratedMediaBytes(
        jpeg(dht(0x00, Array(16).fill(0), [])),
      ),
    ).toThrow(SocialMediaError);
    // Three 1-bit codes: only two exist, so the counts oversubscribe
    // the code space (Kraft sum 3/2 > 1).
    expect(() =>
      inspectGeneratedMediaBytes(
        jpeg(
          dht(0x00, [3, ...Array(15).fill(0)], [0x00, 0x01, 0x02]),
        ),
      ),
    ).toThrow(SocialMediaError);
    // 257 symbols: a table maps byte values, so it holds at most 256.
    expect(() =>
      inspectGeneratedMediaBytes(
        jpeg(
          dht(
            0x10,
            [0, 0, 0, 0, 0, 0, 0, 0, 255, 2, 0, 0, 0, 0, 0, 0],
            Array.from({ length: 257 }, (_, i) => i & 255),
          ),
        ),
      ),
    ).toThrow(SocialMediaError);
    // Two 1-bit codes assign codeword 1, the all-ones codeword JPEG
    // reserves at every length (ITU-T T.81 Annex C), so the counts
    // must leave a slot unused at each length, not merely fit.
    expect(() =>
      inspectGeneratedMediaBytes(
        jpeg(dht(0x00, [2, ...Array(15).fill(0)], [0x00, 0x01])),
      ),
    ).toThrow(SocialMediaError);
    // A repeated symbol byte gets two codewords while another byte
    // value gets none, so the table cannot encode what it claims.
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(dht(0x00, twoSymbols, [0x00, 0x00]))),
    ).toThrow(SocialMediaError);
  });

  it("accepts DC and AC Huffman tables", () => {
    expect(
      inspectGeneratedMediaBytes(
        jpeg(
          dht(0x00, twoSymbols, [0x00, 0x01]),
          dht(0x11, twoSymbols, [0x00, 0x01]),
        ),
      ),
    ).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });

  it("rejects arithmetic-conditioning segments of an odd length", () => {
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(segment(0xcc, [0x00, 0x01, 0x02]))),
    ).toThrow(SocialMediaError);
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(segment(0xcc, []))),
    ).toThrow(SocialMediaError);
    // A conditioning table whose first byte is an impossible
    // class/identifier (class 0 DC or 1 AC, identifier 0 to 3).
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(segment(0xcc, [0xff, 0x00]))),
    ).toThrow(SocialMediaError);
  });

  it("accepts an arithmetic-conditioning segment of an even length", () => {
    expect(
      inspectGeneratedMediaBytes(jpeg(segment(0xcc, [0x00, 0x00]))),
    ).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
    // DC and AC conditioning tables are both valid.
    expect(
      inspectGeneratedMediaBytes(
        jpeg(segment(0xcc, [0x00, 0x00, 0x11, 0x00])),
      ),
    ).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });

  it("rejects restart-interval segments whose length is not 4", () => {
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(segment(0xdd, [0, 4, 0]))),
    ).toThrow(SocialMediaError);
    expect(() =>
      inspectGeneratedMediaBytes(jpeg(segment(0xdd, []))),
    ).toThrow(SocialMediaError);
  });

  it("accepts a restart-interval segment of length 4", () => {
    expect(
      inspectGeneratedMediaBytes(jpeg(segment(0xdd, [0, 4]))),
    ).toMatchObject({
      mime_type: "image/jpeg",
      width: 1,
      height: 1,
    });
  });
});
