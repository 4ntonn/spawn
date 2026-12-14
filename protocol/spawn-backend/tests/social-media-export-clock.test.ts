import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ImmutableMediaExporter,
  SocialMediaError,
  type OwnedMediaPort,
  type SocialMediaBucket,
} from "../src/social/media-export";

const ORIGIN = "https://media.example";
const TOKEN = "a".repeat(64);
const BYTES = new Uint8Array(Array.from({ length: 16 }, (_, i) => i));
const SHA256 = createHash("sha256").update(BYTES).digest();
// Leases expire at 2000 ms in the stored metadata below.
const EXPIRES_AT_MS = 2000;
const RETAIN_UNTIL_MS = 1_800_000_000_000;
const INVALID_CLOCKS = [Number.NaN, Infinity, 0, -1, 1_700_000_000_000.5, 8.64e15 + 1];

function stored(): R2Object {
  return {
    key: "social-exports/v1/key",
    version: "v1",
    size: BYTES.byteLength,
    etag: "etag-1",
    httpEtag: '"etag-1"',
    checksums: { sha256: new Uint8Array(SHA256).buffer },
    uploaded: new Date(0),
    httpMetadata: { contentType: "image/png" },
    customMetadata: {
      schema: "spawn-social-export-v1",
      owner_id: "owner",
      project_id: "project",
      artifact_id: "artifact",
      content_sha256: SHA256.toString("hex"),
      provenance_sha256: "b".repeat(64),
      is_aigc: "true",
      size_bytes: String(BYTES.byteLength),
      expires_at_ms: String(EXPIRES_AT_MS),
    },
    writeHttpMetadata() {},
  };
}

function exporter(now: () => number) {
  const calls: string[] = [];
  const bucket: SocialMediaBucket = {
    async head() {
      calls.push("head");
      return stored();
    },
    async get() {
      calls.push("get");
      return {
        ...stored(),
        body: new Response(BYTES).body!,
        bodyUsed: false,
      } as unknown as R2ObjectBody;
    },
    async put() {
      calls.push("put");
      return null;
    },
  };
  const reader: OwnedMediaPort = {
    async read() {
      calls.push("read");
      throw new SocialMediaError("SOCIAL_MEDIA_SOURCE_UNAVAILABLE", 503);
    },
  };
  return { calls, exporter: new ImmutableMediaExporter({ reader, bucket, origin: ORIGIN, now }) };
}

const SCOPE = { owner_id: "owner", project_id: "project" };
const REF = { artifact_id: "artifact", content_sha256: "sha256:" + SHA256.toString("hex") };

async function prepare(now: number) {
  const { calls, exporter: media } = exporter(() => now);
  try {
    await media.prepare(SCOPE, REF as never, RETAIN_UNTIL_MS);
    return { calls, code: "resolved", status: 0 };
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediaError);
    const failure = error as SocialMediaError;
    return { calls, code: failure.code, status: failure.status };
  }
}

async function serve(now: number) {
  const { calls, exporter: media } = exporter(() => now);
  const response = await media.serve(new Request(`${ORIGIN}/_social/media/${TOKEN}`));
  return { calls, status: response.status };
}

describe("ImmutableMediaExporter clock", () => {
  for (const now of INVALID_CLOCKS) {
    it(`refuses to lease media from clock reading ${now}, like SocialJournal`, async () => {
      expect(await prepare(now)).toEqual({ calls: [], code: "SOCIAL_CLOCK_INVALID", status: 500 });
    });

    it(`does not serve a stored lease from clock reading ${now}`, async () => {
      expect(await serve(now)).toEqual({ calls: [], status: 503 });
    });
  }

  it("still reads the source and serves an unexpired lease from a valid clock", async () => {
    expect(await prepare(1_700_000_000_000)).toEqual({
      calls: ["read"],
      code: "SOCIAL_MEDIA_SOURCE_UNAVAILABLE",
      status: 503,
    });
    expect(await serve(EXPIRES_AT_MS - 1)).toEqual({ calls: ["head", "get"], status: 200 });
    expect(await serve(EXPIRES_AT_MS)).toEqual({ calls: ["head"], status: 404 });
  });

  it("fails closed on throwing or non-callable clocks in prepare() and serve()", async () => {
    for (const badClock of [
      () => {
        throw new Error("clock offline");
      },
      "not-a-function" as unknown as () => number,
    ]) {
      const { calls: prepCalls, exporter: prepMedia } = exporter(badClock);
      await expect(
        prepMedia.prepare(SCOPE, REF as never, RETAIN_UNTIL_MS),
      ).rejects.toMatchObject({ code: "SOCIAL_CLOCK_INVALID", status: 500 });
      expect(prepCalls).toEqual([]);

      const { calls: serveCalls, exporter: serveMedia } = exporter(badClock);
      const response = await serveMedia.serve(new Request(`${ORIGIN}/_social/media/${TOKEN}`));
      expect(response.status).toBe(503);
      expect(serveCalls).toEqual([]);
    }
  });

  it("does not read a media body if the clock fails after the initial route check", async () => {
    let readings = 0;
    const { calls, exporter: media } = exporter(() => {
      if (++readings === 1) return EXPIRES_AT_MS - 1;
      throw new Error("clock unavailable after storage lookup");
    });
    const response = await media.serve(new Request(`${ORIGIN}/_social/media/${TOKEN}`));
    expect(response.status).toBe(404);
    expect(calls).toEqual(["head"]);
    expect(readings).toBe(2);
  });
});
