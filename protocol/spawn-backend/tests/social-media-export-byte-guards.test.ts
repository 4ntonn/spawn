import { createHash } from "node:crypto";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  ImmutableMediaExporter,
  SocialMediaError,
  type OwnedMediaPort,
  type SocialMediaBucket,
} from "../src/social/media-export";

type Es2024ArrayBuffer = ArrayBuffer & {
  resize(newByteLength: number): void;
  transfer(): ArrayBuffer;
};

// Valid 1x1 RGB PNG (signature + IHDR + IDAT + IEND)
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64",
  ),
);
const PNG_SHA = createHash("sha256").update(PNG_BYTES).digest("hex");
const SCOPE = { owner_id: "owner", project_id: "project" };
const REF = { artifact_id: "artifact", content_sha256: `sha256:${PNG_SHA}` };
const NOW = 1_700_000_000_000;
const RETAIN_UNTIL = NOW + 60_000;

function makeExporter(bytes: Uint8Array, sizeBytes = PNG_BYTES.byteLength, maxBytes = 1024) {
  let storedBytes: Uint8Array | null = null;
  const bucket: SocialMediaBucket = {
    async head() { return null; },
    async get() { return null; },
    async put(key, body, options) {
      storedBytes = body;
      return {
        key,
        version: "v1",
        etag: "etag-1",
        httpEtag: '"etag-1"',
        uploaded: new Date(NOW),
        size: body.byteLength,
        checksums: { sha256: new Uint8Array(createHash("sha256").update(body).digest()).buffer },
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      } as unknown as R2Object;
    },
  };
  const reader: OwnedMediaPort = {
    async read() {
      return {
        ...SCOPE,
        ...REF,
        bytes,
        mime_type: "image/png",
        size_bytes: sizeBytes,
        is_aigc: true,
        provenance: { model: "test" },
      };
    },
  };
  return {
    get storedBytes() { return storedBytes; },
    exporter: new ImmutableMediaExporter({
      reader,
      bucket,
      origin: "https://media.example",
      maxBytes,
      now: () => NOW,
    }),
  };
}

describe("ImmutableMediaExporter byte snapshot guards", () => {
  it("rejects detached, out-of-bounds resized, revoked Proxy, and forged oversized subclass bytes with SOCIAL_MEDIA_INTEGRITY_FAILED", async () => {
    const ab = new ArrayBuffer(PNG_BYTES.byteLength) as Es2024ArrayBuffer;
    const detached = new Uint8Array(ab);
    ab.transfer();

    const rab = new (ArrayBuffer as unknown as new (len: number, opts: { maxByteLength: number }) => Es2024ArrayBuffer)(
      PNG_BYTES.byteLength,
      { maxByteLength: PNG_BYTES.byteLength + 16 },
    );
    const oob = new Uint8Array(rab, 0, PNG_BYTES.byteLength);
    rab.resize(2);

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array(PNG_BYTES), {});
    revoke();

    class ForgedOversized extends Uint8Array {
      override get byteLength() {
        return PNG_BYTES.byteLength;
      }
    }
    const forged = new ForgedOversized(2048);

    for (const bad of [detached, oob, revoked, forged]) {
      const { exporter } = makeExporter(bad);
      await expect(exporter.prepare(SCOPE, REF, RETAIN_UNTIL)).rejects.toMatchObject({
        name: "SocialMediaError",
        code: "SOCIAL_MEDIA_INTEGRITY_FAILED",
        status: 409,
      });
    }
  });

  it("accepts cross-realm Uint8Array and preserves 413 for oversized plain Uint8Array", async () => {
    const crossPng = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...PNG_BYTES])})`) as Uint8Array;
    const ok = makeExporter(crossPng);
    const exported = await ok.exporter.prepare(SCOPE, REF, RETAIN_UNTIL);
    expect(exported.mime_type).toBe("image/png");
    expect(exported.size_bytes).toBe(PNG_BYTES.byteLength);
    expect(ok.storedBytes).toEqual(PNG_BYTES);

    const big = new Uint8Array(2048);
    const oversized = makeExporter(big, big.byteLength, 1024);
    await expect(oversized.exporter.prepare(SCOPE, REF, RETAIN_UNTIL)).rejects.toMatchObject({
      name: "SocialMediaError",
      code: "SOCIAL_MEDIA_MEASURED_STREAMING_EXPORTER_REQUIRED",
      status: 413,
    });
  });
});
