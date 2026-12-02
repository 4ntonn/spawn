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
// ffmpeg's own AAC encoder at 44.1 kHz: 1024-sample frames, 1024 priming samples.
const AUDIO_TIMESCALE = 44100;
const AAC_FRAME_TICKS = 1024;
const AUDIO_SAMPLE_BYTES = 40;
const AUDIO_PRIMING = 1024;
// An AAC-LC, 44.1 kHz stereo `esds` (ISO 14496-14); the inspector never reads it.
const ESDS = Buffer.from(
  "000000000319000000041440150000000001f4000001f40005021210060102",
  "hex",
);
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
  /** Omit for no audio track. */
  audio?: Audio;
}
interface Audio {
  /** elst media_time in audio ticks: the encoder delay the edit skips. */
  delay: number;
  /** elst segment_duration in movie ticks; defaults to the video track's duration. */
  segment?: number;
  /** tkhd duration in movie ticks; defaults to `segment`, as ffmpeg 7 and later write it. */
  trackDuration?: number;
  /** Audio media duration in audio ticks; defaults to the delay plus the whole segment. */
  mediaTicks?: number;
  /** Audio ticks the stts box accounts for; defaults to the media duration. */
  timingTicks?: number;
  /** elst media_rate_integer. */
  rate?: number;
}

function mp4({ edit, ctts, audio }: Fixture = {}): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  const segment = audio?.segment ?? duration;
  const audioMedia = audio
    ? audio.mediaTicks ?? audio.delay + (segment * AUDIO_TIMESCALE) / TIMESCALE
    : 0;
  const audioSamples = audio ? Math.ceil(audioMedia / AAC_FRAME_TICKS) : 0;
  const audioSizes = Array<number>(audioSamples).fill(AUDIO_SAMPLE_BYTES);
  const audioTimingTicks = audio?.timingTicks ?? audioMedia;
  const audioFrames = Math.floor(audioTimingTicks / AAC_FRAME_TICKS);
  const audioRemainder = audioTimingTicks % AAC_FRAME_TICKS;
  end += audioSamples * AUDIO_SAMPLE_BYTES;
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  // ffmpeg 4 writes the whole audio media duration into the audio tkhd, which
  // then sets the movie duration; ffmpeg 7 and later write the edit's own duration.
  const movieDuration = audio ? Math.max(duration, audio.trackDuration ?? segment) : duration;
  const mvhd = box(
    "mvhd",
    u32(0, 0, 0, TIMESCALE, movieDuration, 0x10000, 0x01000000, 0, 0),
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
  // One AAC track whose only edit skips the encoder's priming samples, the way
  // ffmpeg writes every MP4 it encodes with AAC audio.
  const audioTrak = audio
    ? box(
        "trak",
        box(
          "tkhd",
          u32(3 /* enabled, in movie */, 0, 0, 2, 0, audio.trackDuration ?? segment),
          u32(0, 0, 0, 0),
          u32(...MATRIX),
          u32(0, 0),
        ),
        box("edts", box("elst", u32(0, 1, segment, audio.delay, (audio.rate ?? 1) << 16))),
        box(
          "mdia",
          box("mdhd", u32(0, 0, 0, AUDIO_TIMESCALE, audioMedia), u16(0x55c4, 0)),
          box("hdlr", u32(0, 0), text("soun"), u32(0, 0, 0)),
          box(
            "minf",
            box("smhd", u32(0), u16(0, 0)),
            box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
            box(
              "stbl",
              box(
                "stsd",
                u32(0, 1),
                box(
                  "mp4a",
                  u32(0),
                  u16(0, 1),
                  u32(0, 0),
                  u16(2, 16),
                  u16(0, 0),
                  u32(AUDIO_TIMESCALE << 16),
                  box("esds", ESDS),
                ),
              ),
              box(
                "stts",
                u32(0, audioRemainder ? 2 : 1),
                u32(audioFrames, AAC_FRAME_TICKS),
                ...(audioRemainder ? [u32(1, audioRemainder)] : []),
              ),
              box(
                "stsz",
                u32(0, 0, audioSamples),
                u32(...audioSizes),
              ),
              box("stsc", u32(0, 1, 1, audioSamples, 1)),
              box("stco", u32(0, 1, audioChunk)),
            ),
          ),
        ),
      )
    : undefined;
  return new Uint8Array(
    Buffer.concat([ftyp, mdat, box("moov", mvhd, trak, ...(audioTrak ? [audioTrak] : []))]),
  );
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

describe("MP4 audio edit-list measurement", () => {
  // ffmpeg writes one edit on every AAC track it encodes. It starts at the
  // encoder's 1024 priming samples and ends at the last sample, so the movie
  // duration still comes from the video track.
  const DELAY = AUDIO_PRIMING;

  it("measures the edit ffmpeg 7 and later write, with the edit's duration in tkhd", () => {
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY } })),
    ).toEqual(MEASURED);
  });

  it("measures the ffmpeg 4 shape, whose audio tkhd keeps the whole media duration", () => {
    // ceil((1024 + 2 x 44100) x 1000 / 44100) = 2024 movie ticks: the audio
    // track is the longest one, so the movie lasts 2.024 seconds.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, trackDuration: 2024 } }),
      ),
    ).toEqual({ ...MEASURED, duration_seconds: 2.024 });
  });

  it("measures the rounded shape, with the edit one tick under the media end and tkhd one tick over the edit", () => {
    // ffmpeg rounds the edit and the track duration separately; a 22.05 kHz
    // clip rendered through the caption path comes out exactly like this.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 2000, trackDuration: 2001, mediaTicks: 89241 } }),
      ),
    ).toEqual({ ...MEASURED, duration_seconds: 2.001 });
  });

  it("accepts the edit one movie tick short of the media end, as ffmpeg rounds it", () => {
    // (67175 - 1024) ticks is 1500.02 movie ticks; ffmpeg rounds the edit up
    // to 1501, so an edit of 1500 or 1501 covers the same media.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1500, mediaTicks: 67175 } }),
      ),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1501, mediaTicks: 67175 } }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an audio edit two movie ticks short of the media end", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1499, mediaTicks: 67175 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio edit that ends before the last sample", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1500, mediaTicks: 89224 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio edit that runs past the last sample", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 2002, mediaTicks: 89224 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio edit that starts at the last sample", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: 89224, mediaTicks: 89224, segment: 1 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses a non-unit audio edit rate", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, rate: 2 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio tkhd that matches neither the edit nor the media", () => {
    // The media is 2024 movie ticks and the edit 2000, so 2012 is two away from both.
    for (const trackDuration of [1900, 2012, 2022])
      refusal(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, trackDuration } }),
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
  });

  it("still checks an audio track's sample timings against its media duration", () => {
    // The edit fits the 88200 ticks after the delay, but the stts box only
    // accounts for 87152 of them.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, timingTicks: 87152 } }),
      "SOCIAL_MEDIA_INVALID",
      422,
    );
  });
});
