import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures: one enabled video
// track, 40 samples at 20 fps in 10 chunks inside one mdat, no audio. Movie and
// media share one timescale, so one tick means the same in both.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const WIDTH = 320;
const HEIGHT = 240;
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
// Recorded from `ffmpeg -c:v libx264` (SPS/PPS only; never decoded here).
const AVC_C = Buffer.from(
  "0164000dffe100176764000dacb20283f60220000003002000000781e2854901000668ebc3cb22c0fdf8f800",
  "hex",
);

function u32(...values: number[]): Buffer {
  const bytes: number[] = [];
  for (const value of values) bytes.push(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  return Buffer.from(bytes);
}
function u16(...values: number[]): Buffer {
  return Buffer.from(values.flatMap((value) => [(value >>> 8) & 255, value & 255]));
}
function text(value: string): Buffer {
  return Buffer.from(value, "latin1");
}
function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(body.length + 8), text(type), body]);
}

interface Edit {
  /** elst media_time in media ticks. */
  mediaTime: number;
  /** elst media_rate_integer. */
  rate?: number;
}
interface Fixture {
  /** Omit for no edit list. */
  edit?: Edit;
  /** ctts entries as [sample count, composition offset]; omit for no ctts box. */
  ctts?: [number, number][];
}

function mp4({ edit, ctts }: Fixture = {}): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  const mvhd = box(
    "mvhd",
    u32(0, 0, 0, TIMESCALE, duration, 0x10000, 0x01000000, 0, 0),
    u32(...MATRIX),
    u32(0, 0, 0, 0, 0, 0, 2),
  );
  const tkhd = box(
    "tkhd",
    u32(1 /* enabled */, 0, 0, 1, 0, duration),
    u32(0, 0, 0, 0),
    u32(...MATRIX),
    u32(WIDTH << 16, HEIGHT << 16),
  );
  const edts =
    edit === undefined
      ? []
      : [box("edts", box("elst", u32(0, 1, duration, edit.mediaTime, (edit.rate ?? 1) << 16)))];
  const avc1 = box(
    "avc1",
    u32(0),
    u16(0, 1),
    u16(0, 0),
    u32(0, 0, 0),
    u16(WIDTH, HEIGHT),
    u32(0x480000, 0x480000, 0),
    u16(1),
    Buffer.alloc(32),
    u16(0x18, 0xffff),
    box("avcC", AVC_C),
  );
  const composition = ctts
    ? [box("ctts", u32(0, ctts.length), ...ctts.map(([count, value]) => u32(count, value)))]
    : [];
  const stbl = box(
    "stbl",
    box("stsd", u32(0, 1), avc1),
    box("stts", u32(0, 1, SAMPLES, SAMPLE_TICKS)),
    box("stsz", u32(0, 0, SAMPLES), u32(...sizes)),
    ...composition,
    box("stsc", u32(0, 1, 1, CHUNK_SAMPLES, 1)),
    box("stco", u32(0, chunks.length), u32(...chunks)),
  );
  const trak = box(
    "trak",
    tkhd,
    ...edts,
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0)),
      box("hdlr", u32(0, 0), text("vide"), u32(0, 0, 0)),
      box("minf", box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))), stbl),
    ),
  );
  return new Uint8Array(Buffer.concat([ftyp, mdat, box("moov", mvhd, trak)]));
}

const MEASURED = { mime_type: "video/mp4", width: WIDTH, height: HEIGHT, duration_seconds: 2 };

function refusal(bytes: Uint8Array, code: string, status: number): void {
  try {
    inspectGeneratedMediaBytes(bytes);
    expect.unreachable(`Expected SocialMediaError(${code}, ${status})`);
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediaError);
    expect((error as SocialMediaError).code).toBe(code);
    expect((error as SocialMediaError).status).toBe(status);
  }
}

describe("MP4 edit-list measurement", () => {
  it("measures a track without an edit list", () => {
    expect(inspectGeneratedMediaBytes(mp4())).toEqual(MEASURED);
  });

  it("measures the unit-rate edit that starts at media time 0 and has no ctts box", () => {
    // ffmpeg writes exactly this edit list for every encode without B-frames
    // (`-bf 0`, `-profile:v baseline`, `-tune zerolatency`, mpeg4, ...).
    // It delays nothing, so the samples present as they decode.
    expect(inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 } }))).toEqual(MEASURED);
  });

  it("still measures a composition-delay edit whose ctts keeps every sample interval", () => {
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 100 }, ctts: [[SAMPLES, 100]] })),
    ).toEqual(MEASURED);
  });

  it("refuses a zero-delay edit whose ctts moves the first presentation away from 0", () => {
    refusal(mp4({ edit: { mediaTime: 0 }, ctts: [[SAMPLES, 100]] }), "SOCIAL_MEDIA_INVALID", 422);
  });

  it("refuses a composition-delay edit without a ctts box", () => {
    refusal(mp4({ edit: { mediaTime: 100 } }), "SOCIAL_MEDIA_INVALID", 422);
  });

  it("still refuses a non-unit edit rate as unsupported", () => {
    refusal(
      mp4({ edit: { mediaTime: 0, rate: 2 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });
});
