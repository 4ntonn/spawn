import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ImmutableMediaExporter,
  type OwnedMediaPort,
  type SocialMediaBucket,
} from "../src/social/media-export";

const ORIGIN = "https://media.example";
const TOKEN = "a".repeat(64);
const BYTES = new Uint8Array(Array.from({ length: 16 }, (_, i) => i));
const SHA256 = createHash("sha256").update(BYTES).digest();

function stored(range?: { offset: number; length: number }): R2Object {
  return {
    key: "social-exports/v1/key",
    version: "v1",
    size: BYTES.byteLength,
    etag: "etag-1",
    httpEtag: '"etag-1"',
    checksums: { sha256: new Uint8Array(SHA256).buffer },
    uploaded: new Date(0),
    range,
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
      expires_at_ms: "2000",
    },
    writeHttpMetadata() {},
  };
}

function exporter(): ImmutableMediaExporter {
  const bucket: SocialMediaBucket = {
    async head() {
      return stored();
    },
    async get(_key, options) {
      const requested = options.range as { offset: number; length: number } | undefined;
      const offset = requested?.offset ?? 0;
      const length = requested?.length ?? BYTES.byteLength;
      const chunk = BYTES.slice(offset, offset + length);
      return {
        ...stored(requested && { offset, length }),
        body: new Response(chunk).body!,
        bodyUsed: false,
      } as unknown as R2ObjectBody;
    },
    async put() {
      return null;
    },
  };
  const reader: OwnedMediaPort = {
    async read() {
      throw new Error("not used");
    },
  };
  return new ImmutableMediaExporter({ reader, bucket, origin: ORIGIN, now: () => 1000 });
}

async function fetchMedia(range?: string, ifRange?: string) {
  const headers =
    range === undefined && ifRange === undefined
      ? undefined
      : {
          ...(range === undefined ? {} : { Range: range }),
          ...(ifRange === undefined ? {} : { "If-Range": ifRange }),
        };
  const response = await exporter().serve(
    new Request(`${ORIGIN}/_social/media/${TOKEN}`, { headers }),
  );
  return {
    status: response.status,
    contentRange: response.headers.get("Content-Range"),
    contentLength: response.headers.get("Content-Length"),
    body: response.status < 300 ? [...new Uint8Array(await response.arrayBuffer())] : [],
  };
}

const FULL = { status: 200, contentRange: null, contentLength: "16", body: [...BYTES] };

describe("leased social media serve: Range header", () => {
  it("serves the full snapshot when the Range field uses a unit it does not understand", async () => {
    // RFC 9110 section 14.2: an origin server MUST ignore a Range header field
    // that contains a range unit it does not understand.
    expect(await fetchMedia("items=0-3")).toEqual(FULL);
  });

  it("serves the full snapshot instead of 416 for a satisfiable multi-range request", async () => {
    // Multipart byteranges are not produced here, so the field is ignored (a
    // server MAY ignore the Range header field); 416 is for ranges that do not
    // overlap the representation.
    expect(await fetchMedia("bytes=0-3, 8-11")).toEqual(FULL);
    expect(await fetchMedia("bytes=0-3,8-11")).toEqual(FULL);
  });

  it("keeps single byte ranges and their 416 answers", async () => {
    expect(await fetchMedia()).toEqual(FULL);
    expect(await fetchMedia("Bytes=2-5")).toEqual({
      status: 206,
      contentRange: "bytes 2-5/16",
      contentLength: "4",
      body: [...BYTES.slice(2, 6)],
    });
    expect(await fetchMedia("bytes=2-5")).toEqual({
      status: 206,
      contentRange: "bytes 2-5/16",
      contentLength: "4",
      body: [2, 3, 4, 5],
    });
    expect(await fetchMedia("bytes=-4")).toEqual({
      status: 206,
      contentRange: "bytes 12-15/16",
      contentLength: "4",
      body: [12, 13, 14, 15],
    });
    expect(await fetchMedia("bytes=16-")).toMatchObject({
      status: 416,
      contentRange: "bytes */16",
    });
    expect(await fetchMedia("bytes=-0")).toMatchObject({ status: 416 });
    expect(await fetchMedia("bytes=5-2")).toMatchObject({ status: 416 });
  });
});

async function headMedia(range?: string) {
  const headers = range === undefined ? undefined : { Range: range };
  const response = await exporter().serve(
    new Request(`${ORIGIN}/_social/media/${TOKEN}`, { method: "HEAD", headers }),
  );
  return {
    status: response.status,
    contentRange: response.headers.get("Content-Range"),
    contentLength: response.headers.get("Content-Length"),
    acceptRanges: response.headers.get("Accept-Ranges"),
  };
}

const FULL_HEAD = {
  status: 200,
  contentRange: null,
  contentLength: "16",
  acceptRanges: "bytes",
};

describe("leased social media serve: Range on HEAD", () => {
  it("ignores Range on HEAD and describes the whole snapshot", async () => {
    // RFC 9110 section 14.2: a server MUST ignore a Range header field received
    // with a request method for which range handling is not defined; GET is
    // the only such method.
    expect(await headMedia()).toEqual(FULL_HEAD);
    expect(await headMedia("bytes=2-5")).toEqual(FULL_HEAD);
    expect(await headMedia("bytes=-4")).toEqual(FULL_HEAD);
  });

  it("does not answer 416 to HEAD for a range GET could not satisfy", async () => {
    expect(await headMedia("bytes=16-")).toEqual(FULL_HEAD);
    expect(await headMedia("bytes=5-2")).toEqual(FULL_HEAD);
  });

  it("keeps the GET range answers for the same fields", async () => {
    expect(await fetchMedia("bytes=2-5")).toMatchObject({
      status: 206,
      contentRange: "bytes 2-5/16",
    });
    expect(await fetchMedia("bytes=16-")).toMatchObject({ status: 416 });
  });
});

describe("leased social media serve: positions past the safe-integer range", () => {
  // RFC 9110 section 14.1.2: a last-pos at or past the representation length
  // selects the remainder, and a suffix-length longer than the representation
  // selects all of it. Both stay satisfiable however many digits they have.
  const UINT64_MAX = "18446744073709551615";

  it("serves the remainder for a last-pos past the safe-integer range", async () => {
    expect(await fetchMedia(`bytes=2-${UINT64_MAX}`)).toEqual({
      status: 206,
      contentRange: "bytes 2-15/16",
      contentLength: "14",
      body: [...BYTES.slice(2)],
    });
    expect(await fetchMedia("bytes=0-9007199254740992")).toEqual({
      status: 206,
      contentRange: "bytes 0-15/16",
      contentLength: "16",
      body: [...BYTES],
    });
  });

  it("serves the whole snapshot for a suffix-length past the safe-integer range", async () => {
    expect(await fetchMedia(`bytes=-${UINT64_MAX}`)).toEqual({
      status: 206,
      contentRange: "bytes 0-15/16",
      contentLength: "16",
      body: [...BYTES],
    });
  });

  it("stays satisfiable when a suffix-length or last-pos has far more than 128 digits", async () => {
    const LONG = "9".repeat(200);
    expect(await fetchMedia(`bytes=-${LONG}`)).toEqual({
      status: 206,
      contentRange: "bytes 0-15/16",
      contentLength: "16",
      body: [...BYTES],
    });
    expect(await fetchMedia(`bytes=2-${LONG}`)).toEqual({
      status: 206,
      contentRange: "bytes 2-15/16",
      contentLength: "14",
      body: [...BYTES.slice(2)],
    });
  });

  it("still answers 416 for a first-pos past the safe-integer range", async () => {
    expect(await fetchMedia(`bytes=${UINT64_MAX}-`)).toMatchObject({
      status: 416,
      contentRange: "bytes */16",
    });
    expect(await fetchMedia(`bytes=${UINT64_MAX}-${UINT64_MAX}`)).toMatchObject({
      status: 416,
      contentRange: "bytes */16",
    });
    expect(await fetchMedia(`bytes=${"9".repeat(200)}-`)).toMatchObject({
      status: 416,
      contentRange: "bytes */16",
    });
  });
});

describe("leased social media serve: If-Range", () => {
  // RFC 9110 section 13.1.5: a server MUST ignore the Range field when the
  // If-Range validator does not match the current representation, so a client
  // resuming a download never splices a slice of one representation onto
  // another. This route issues no ETag or Last-Modified validator at all, so
  // no If-Range value can match and the whole snapshot is served instead.
  it("serves the full snapshot when If-Range carries an entity-tag", async () => {
    expect(await fetchMedia("bytes=2-5", '"etag-1"')).toEqual(FULL);
    expect(await fetchMedia("bytes=2-5", 'W/"etag-1"')).toEqual(FULL);
    expect(await fetchMedia("bytes=-4", '"some-other-etag"')).toEqual(FULL);
  });

  it("serves the full snapshot when If-Range carries an HTTP-date", async () => {
    expect(
      await fetchMedia("bytes=2-5", "Thu, 01 Jan 1970 00:00:00 GMT"),
    ).toEqual(FULL);
  });

  it("does not answer 416 to an unsatisfiable range guarded by If-Range", async () => {
    expect(await fetchMedia("bytes=16-", '"etag-1"')).toEqual(FULL);
  });

  it("keeps the range answers when no If-Range field is sent", async () => {
    expect(await fetchMedia("bytes=2-5")).toMatchObject({
      status: 206,
      contentRange: "bytes 2-5/16",
    });
    expect(await fetchMedia("bytes=16-")).toMatchObject({ status: 416 });
  });
});

describe("leased social media serve: If-Match / If-None-Match", () => {
  // RFC 9110 sections 13.1.1-13.1.2 and 13.2.2: a server MUST evaluate
  // If-Match and If-None-Match before performing the method. This route
  // issues no ETag, so a specific entity-tag can never match, while "*"
  // matches the existing snapshot: If-Match with a tag is a failed
  // precondition (412), and If-None-Match: * on GET/HEAD is 304.
  async function fetchConditional(headers: Record<string, string>, method = "GET") {
    const response = await exporter().serve(
      new Request(`${ORIGIN}/_social/media/${TOKEN}`, { method, headers }),
    );
    return {
      status: response.status,
      // Read the actual body for every status so a 412/304 assertion
      // proves the response was bodyless instead of assuming it.
      body: [...new Uint8Array(await response.arrayBuffer())],
    };
  }

  it("answers 412 when If-Match carries a specific entity-tag", async () => {
    expect(await fetchConditional({ "If-Match": '"etag-1"' })).toEqual({ status: 412, body: [] });
    expect(await fetchConditional({ "If-Match": 'W/"etag-1"' })).toEqual({ status: 412, body: [] });
    expect(await fetchConditional({ "If-Match": '"a", "b"' })).toEqual({ status: 412, body: [] });
  });

  it("does not treat punctuation inside a quoted entity-tag as a wildcard", async () => {
    // RFC 9110 section 8.8.3 permits commas and asterisks inside the
    // quoted opaque tag, and sections 13.1.1-13.1.2 reserve "*" for
    // the entire field value: '"x,*,y"' is one specific tag, which can
    // never match this route, not a wildcard plus another tag.
    expect(await fetchConditional({ "If-Match": '"x,*,y"' })).toEqual({ status: 412, body: [] });
    expect(await fetchConditional({ "If-Match": 'W/"x,*,y"' })).toEqual({ status: 412, body: [] });
    expect(await fetchConditional({ "If-None-Match": '"x,*,y"' })).toEqual({
      status: 200,
      body: [...BYTES],
    });
    expect(await fetchConditional({ "If-None-Match": 'W/"x,*,y"' })).toEqual({
      status: 200,
      body: [...BYTES],
    });
    // The wildcard itself still works with surrounding HTTP whitespace.
    expect(await fetchConditional({ "If-Match": " * " })).toEqual({ status: 200, body: [...BYTES] });
    expect(await fetchConditional({ "If-None-Match": " * " })).toEqual({ status: 304, body: [] });
  });

  it("serves normally when If-Match is *", async () => {
    expect(await fetchConditional({ "If-Match": "*" })).toEqual({ status: 200, body: [...BYTES] });
  });

  it("answers 304 when If-None-Match is *", async () => {
    expect(await fetchConditional({ "If-None-Match": "*" })).toEqual({ status: 304, body: [] });
    expect(await fetchConditional({ "If-None-Match": "*" }, "HEAD")).toEqual({ status: 304, body: [] });
  });

  it("serves normally when If-None-Match carries a specific entity-tag", async () => {
    expect(await fetchConditional({ "If-None-Match": '"etag-1"' })).toEqual({ status: 200, body: [...BYTES] });
  });

  it("answers 405, not 304, to If-None-Match: * on other methods", async () => {
    // RFC 9110 section 13.1.2 would require 412 for If-None-Match: *
    // outside GET/HEAD, but serve() only allows GET/HEAD at all: the
    // method gate answers 405 before any precondition is evaluated,
    // so the 304 branch is unreachable for other methods.
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await exporter().serve(
        new Request(`${ORIGIN}/_social/media/${TOKEN}`, {
          method,
          headers: { "If-None-Match": "*" },
        }),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, HEAD");
    }
  });

  it("answers 412 to an empty If-Match and serves an empty If-None-Match", async () => {
    // RFC 9110 section 13.1.1: If-Match is "*" / #entity-tag, and the
    // # list rule admits an empty list; evaluation step 3 makes any
    // value that is neither "*" nor a matching tag list false, with no
    // ignore-invalid rule like the date preconditions have, so an
    // empty If-Match is a failed precondition. Section 13.1.2 step 3
    // is the mirror image: an empty If-None-Match is true, so the
    // snapshot serves.
    expect(await fetchConditional({ "If-Match": "" })).toEqual({ status: 412, body: [] });
    expect(await fetchConditional({ "If-None-Match": "" })).toEqual({
      status: 200,
      body: [...BYTES],
    });
  });

  it("evaluates If-Match before Range and If-None-Match", async () => {
    expect(
      await fetchConditional({ "If-Match": '"etag-1"', "If-None-Match": "*", Range: "bytes=2-5" }),
    ).toEqual({ status: 412, body: [] });
    expect(
      await fetchConditional({ "If-None-Match": "*", Range: "bytes=2-5" }),
    ).toEqual({ status: 304, body: [] });
  });
});
