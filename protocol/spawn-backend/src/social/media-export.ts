/** Immutable, bounded social-media snapshots. The bucket must remain private;
 * only serve() exposes a leased fetch URL. No provider URL or caller-supplied
 * storage key is accepted. This inspects container metadata, not codec decodability
 * or a platform's codec requirements, and never transforms media. */
import type { SocialExportReceipt } from "./export-cleanup";

export interface SocialScope {
  owner_id: string;
  project_id: string;
}

export interface ArtifactRef {
  artifact_id: string;
  content_sha256: string;
  room_id?: string;
  room_artifact_id?: string;
  room_revision?: number;
  room_content_hash?: string;
}

/** A trusted source adapter must resolve the authenticated scope, owned artifact,
 * and pinned room revision before returning bytes. It must bound its own read;
 * the exporter cannot undo an oversized allocation made by a source adapter. */
export interface OwnedMediaPort {
  read(
    scope: SocialScope,
    ref: ArtifactRef,
  ): Promise<
    SocialScope &
      ArtifactRef & {
        bytes: Uint8Array;
        mime_type: string;
        size_bytes: number;
        is_aigc: boolean;
        provenance: Record<string, string>;
      }
  >;
}

export interface ExportedMedia {
  url: string;
  mime_type: "image/jpeg" | "image/png" | "image/webp" | "video/mp4";
  size_bytes: number;
  width: number;
  height: number;
  duration_seconds?: number;
  content_sha256: string;
  is_aigc: boolean;
  expires_at: string;
  artifact: ArtifactRef;
}

export class SocialMediaError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 422,
  ) {
    super(code);
    this.name = "SocialMediaError";
  }
}

/** Only the R2 overloads used here. A complete R2Bucket satisfies this port. */
export interface SocialMediaBucket {
  head: R2Bucket["head"];
  get(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional },
  ): Promise<R2ObjectBody | R2Object | null>;
  put(
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    options: R2PutOptions & { onlyIf: R2Conditional },
  ): Promise<R2Object | null>;
}

// Two owned byte buffers plus hashing/storage overhead must fit a Worker isolate.
// Larger exports require an external service that measures and streams media.
const INLINE_MAX_BYTES = 32 * 1024 * 1024;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")!.get!;
const typedArraySet = typedArrayPrototype.set as (this: Uint8Array, array: ArrayLike<number>) => void;

function snapshotBytes(value: unknown, expectedSize: number, maxBytes: number): Uint8Array<ArrayBuffer> {
  let length: number;
  try {
    if (typedArrayTag.call(value) !== "Uint8Array") throw TypeError();
    length = typedArrayLength.call(value) as number;
  } catch {
    throw new SocialMediaError("SOCIAL_MEDIA_INTEGRITY_FAILED", 409);
  }
  requireValue(
    Number.isSafeInteger(expectedSize) && expectedSize > 0 && expectedSize === length,
    "SOCIAL_MEDIA_INTEGRITY_FAILED",
    409,
  );
  requireValue(
    expectedSize <= maxBytes,
    "SOCIAL_MEDIA_MEASURED_STREAMING_EXPORTER_REQUIRED",
    413,
  );
  try {
    const out = new Uint8Array(new ArrayBuffer(length));
    typedArraySet.call(out, value as Uint8Array);
    return out;
  } catch {
    throw new SocialMediaError("SOCIAL_MEDIA_INTEGRITY_FAILED", 409);
  }
}
const SCHEMA = "spawn-social-export-v1";
const FETCH_PREFIX = "/_social/media/";
const STORAGE_PREFIX = "social-exports/v1/";
const HASH = /^(?:sha256:)?[a-f0-9]{64}$/;
const MIMES = new Set(["image/jpeg", "image/png", "image/webp", "video/mp4"]);
const PIN_FIELDS = [
  "room_id",
  "room_artifact_id",
  "room_revision",
  "room_content_hash",
] as const;

// The bounds SocialJournal and SocialExportCleanup apply to the same injected clock.
const validClock = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 8.64e15;

function requireValue(
  valid: unknown,
  code = "SOCIAL_MEDIA_INVALID",
  status = 422,
): asserts valid {
  if (!valid) throw new SocialMediaError(code, status);
}

function identity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    new TextEncoder().encode(value).byteLength <= 160
  );
}

function hashHex(value: string): string {
  return value.replace(/^sha256:/, "");
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(result), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function snapshotRef(input: ArtifactRef): ArtifactRef {
  requireValue(
    input && identity(input.artifact_id) && HASH.test(input.content_sha256),
    "SOCIAL_MEDIA_ARTIFACT_INVALID",
  );
  const result: ArtifactRef = {
    artifact_id: input.artifact_id,
    content_sha256: input.content_sha256,
  };
  const pinned = PIN_FIELDS.some((field) => input[field] !== undefined);
  if (pinned) {
    requireValue(
      identity(input.room_id) &&
        identity(input.room_artifact_id) &&
        Number.isSafeInteger(input.room_revision) &&
        input.room_revision! > 0 &&
        typeof input.room_content_hash === "string" &&
        HASH.test(input.room_content_hash),
      "SOCIAL_MEDIA_ROOM_PIN_REQUIRED",
      409,
    );
    result.room_id = input.room_id;
    result.room_artifact_id = input.room_artifact_id;
    result.room_revision = input.room_revision;
    result.room_content_hash = input.room_content_hash;
  }
  return result;
}

function provenanceSnapshot(provenance: Record<string, string>): string {
  requireValue(
    provenance && typeof provenance === "object" && !Array.isArray(provenance),
    "SOCIAL_MEDIA_PROVENANCE_INVALID",
  );
  const keys = Object.keys(provenance).sort();
  requireValue(
    keys.length > 0 &&
      keys.length <= 32 &&
      keys.every(
        (key) =>
          identity(key) &&
          typeof provenance[key] === "string" &&
          provenance[key].length > 0 &&
          provenance[key].length <= 2048,
      ),
    "SOCIAL_MEDIA_PROVENANCE_INVALID",
  );
  // Store a digest, never a provider URL or private provenance text, in R2 metadata.
  const encoded = JSON.stringify(keys.map((key) => [key, provenance[key]]));
  requireValue(
    new TextEncoder().encode(encoded).byteLength <= 16 * 1024,
    "SOCIAL_MEDIA_PROVENANCE_INVALID",
  );
  return encoded;
}

interface Measurement {
  mime_type: ExportedMedia["mime_type"];
  width: number;
  height: number;
  duration_seconds?: number;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function imageDimensions(width: number, height: number) {
  requireValue(
    Number.isSafeInteger(width) &&
      Number.isSafeInteger(height) &&
      width > 0 &&
      height > 0 &&
      width * height <= 0xffffffff,
  );
  return { width, height };
}

function jpeg(bytes: Uint8Array): Measurement {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let frames = 0;
  let frameMarker = 0;
  let scans = 0;
  let components = 0;
  let componentIds: number[] = [];
  let componentBlocks: number[] = [];
  let width = 0;
  let height = 0;
  let markers = 0;
  let restartInterval = 0;
  let jfif = false;
  let exif = false;
  let iccCount = 0;
  const iccChunks = new Set<number>();
  while (offset < bytes.length) {
    requireValue(++markers <= 4096 && bytes[offset++] === 0xff);
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    requireValue(offset < bytes.length);
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      requireValue(
        frames === 1 &&
          scans > 0 &&
          offset === bytes.length &&
          iccChunks.size === iccCount,
      );
      return { mime_type: "image/jpeg", ...imageDimensions(width, height) };
    }
    requireValue(
      marker !== 0 &&
        marker !== 0xd8 &&
        marker !== 0x01 &&
        !(marker >= 0xd0 && marker <= 0xd7) &&
        offset + 2 <= bytes.length,
    );
    const length = view.getUint16(offset);
    requireValue(length >= 2 && offset + length <= bytes.length);
    const payload = offset + 2;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      requireValue([0xc0, 0xc1, 0xc2].includes(marker));
      frameMarker = marker;
      requireValue(++frames === 1 && length >= 11 && bytes[payload] === 8);
      height = view.getUint16(payload + 1);
      width = view.getUint16(payload + 3);
      components = bytes[payload + 5];
      requireValue(
        [1, 3, 4].includes(components) && length === 8 + 3 * components,
      );
      for (let i = 0; i < components; i++) {
        const sampling = bytes[payload + 7 + 3 * i];
        requireValue(
          [1, 2, 3, 4].includes(sampling >> 4) &&
            [1, 2, 3, 4].includes(sampling & 0x0f) &&
            bytes[payload + 8 + 3 * i] <= 3,
        );
      }
      componentIds = Array.from(
        { length: components },
        (_, i) => bytes[payload + 6 + 3 * i],
      );
      // A frame's component identifiers must be distinct (ITU-T T.81
      // Annex B.2.2): a scan selector names its component by id, so a
      // repeated id leaves the scan ambiguous.
      requireValue(new Set(componentIds).size === components);
      // Data units per MCU of each component: its sampling factors H x V.
      componentBlocks = Array.from({ length: components }, (_, i) => {
        const sampling = bytes[payload + 7 + 3 * i];
        return (sampling >> 4) * (sampling & 0x0f);
      });
      imageDimensions(width, height);
    }
    if (marker === 0xdb) {
      // A DQT segment carries one or more quantization tables, each a
      // precision/identifier byte (precision 0 or 1, identifier 0 to 3)
      // followed by 64 entries of that precision. Every entry Qk runs
      // 1 to 255 (8-bit) or 1 to 65535 (16-bit) (ITU-T T.81 Annex
      // B.2.4.1); a zero entry leaves dequantization with no divisor
      // step, so no decoder could use the table.
      let at = payload;
      requireValue(length > 2);
      while (at < offset + length) {
        const precision = bytes[at] >> 4;
        requireValue(precision <= 1 && (bytes[at] & 0x0f) <= 3);
        const entryBytes = precision + 1;
        requireValue(at + 1 + 64 * entryBytes <= offset + length);
        for (let i = 0; i < 64; i++) {
          const entry = at + 1 + i * entryBytes;
          requireValue(
            entryBytes === 1
              ? bytes[entry] > 0
              : bytes[entry] > 0 || bytes[entry + 1] > 0,
          );
        }
        at += 1 + 64 * entryBytes;
      }
      requireValue(at === offset + length);
    }
    if (marker === 0xc4) {
      // A DHT segment carries one or more Huffman tables, each a
      // class/identifier byte (class 0 DC or 1 AC, identifier 0 to 3)
      // followed by 16 count bytes and exactly sum(counts) symbols.
      let at = payload;
      let tables = 0;
      requireValue(length > 2);
      while (at < offset + length) {
        const table = bytes[at];
        requireValue((table >> 4) <= 1 && (table & 0x0f) <= 3);
        requireValue(at + 17 <= offset + length);
        let symbols = 0;
        // The counts must describe a code a decoder could use: at
        // least one symbol, at most the 256 byte values, and never
        // more codes of a length than the code space left by the
        // shorter lengths (the Kraft bound). A slot must also stay
        // unused at every length: filling one exactly assigns the
        // all-ones codeword JPEG reserves (ITU-T T.81 Annex C). Each
        // symbol byte may appear once, or it would hold two codewords
        // while another byte value holds none.
        let slots = 1;
        for (let i = 0; i < 16; i++) {
          const count = bytes[at + 1 + i];
          symbols += count;
          slots = slots * 2 - count;
          requireValue(slots > 0);
        }
        requireValue(symbols >= 1 && symbols <= 256);
        requireValue(at + 17 + symbols <= offset + length);
        requireValue(
          new Set(bytes.subarray(at + 17, at + 17 + symbols)).size ===
            symbols,
        );
        at += 17 + symbols;
        tables++;
      }
      requireValue(tables > 0 && at === offset + length);
    }
    if (marker === 0xcc) {
      // A DAC segment carries one or more arithmetic-conditioning tables
      // of two bytes each, so its payload length is even and non-empty.
      // Each table's first byte is the same Tc/Tb encoding as DHT/DQT
      // (class 0 DC or 1 AC, identifier 0 to 3).
      requireValue(length > 2 && (length - 2) % 2 === 0);
      for (let at = payload; at < offset + length; at += 2) {
        const table = bytes[at];
        requireValue((table >> 4) <= 1 && (table & 0x0f) <= 3);
      }
    }
    if (marker === 0xdd) {
      // A DRI segment carries exactly one 2-byte restart interval.
      requireValue(length === 4);
      restartInterval = view.getUint16(payload);
    }
    if (marker === 0xe0 && length >= 7) {
      // An APP0 segment that claims JFIF or its JFXX extension must
      // carry the header that name defines (JFIF 1.02): a 1.x version,
      // a density unit of 0, 1 or 2, nonzero densities, and exactly
      // the 3-byte-per-pixel thumbnail its dimensions declare. A
      // second JFIF header, or an extension with no header before
      // it, leaves readers two densities and thumbnails to pick from.
      const identifier = ascii(bytes, payload, 5);
      if (identifier === "JFIF\0") {
        requireValue(
          !jfif &&
            length >= 16 &&
            bytes[payload + 5] === 1 &&
            bytes[payload + 7] <= 2 &&
            view.getUint16(payload + 8) > 0 &&
            view.getUint16(payload + 10) > 0 &&
            length ===
              16 + 3 * bytes[payload + 12] * bytes[payload + 13],
        );
        jfif = true;
      } else if (identifier === "JFXX\0") {
        const extension = bytes[payload + 5];
        requireValue(jfif && [0x10, 0x11, 0x13].includes(extension));
        if (extension === 0x10)
          // The extension thumbnail is a whole JPEG stream.
          requireValue(
            length >= 10 &&
              bytes[payload + 6] === 0xff &&
              bytes[payload + 7] === 0xd8 &&
              bytes[offset + length - 2] === 0xff &&
              bytes[offset + length - 1] === 0xd9,
          );
        else
          requireValue(
            length >= 10 &&
              length ===
                10 +
                  (extension === 0x11 ? 768 : 0) +
                  (extension === 0x11 ? 1 : 3) *
                    bytes[payload + 6] *
                    bytes[payload + 7],
          );
      }
    }
    if (
      marker === 0xe1 &&
      length >= 8 &&
      ascii(bytes, payload, 6) === "Exif\0\0"
    ) {
      // An APP1 segment that claims Exif must carry the TIFF header that
      // name defines, as the PNG eXIf chunk check requires: a byte order
      // (II or MM), the 42 magic in that order, and a first IFD offset
      // inside the segment. A second Exif header leaves readers two to
      // pick from. Other APP1 identifiers (XMP) stay generic.
      const tiff = payload + 6;
      const tiffLength = length - 8;
      requireValue(!exif && tiffLength >= 8);
      const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
      requireValue(little || big);
      const ifd = little
        ? view.getUint32(tiff + 4, true)
        : view.getUint32(tiff + 4);
      requireValue(
        (little
          ? bytes[tiff + 2] === 42 && bytes[tiff + 3] === 0
          : bytes[tiff + 2] === 0 && bytes[tiff + 3] === 42) &&
          ifd >= 8 &&
          ifd < tiffLength,
      );
      exif = true;
    }
    if (
      marker === 0xe2 &&
      length >= 14 &&
      ascii(bytes, payload, 12) === "ICC_PROFILE\0"
    ) {
      // An ICC profile too large for one APP2 segment is split into
      // chunks numbered 1..count after the identifier; the profile
      // only exists once every chunk has arrived exactly once, all
      // agreeing on the count, each carrying profile bytes.
      const sequence = bytes[payload + 12];
      const count = bytes[payload + 13];
      requireValue(
        length > 16 &&
          count > 0 &&
          sequence >= 1 &&
          sequence <= count &&
          (iccCount === 0 || iccCount === count) &&
          !iccChunks.has(sequence),
      );
      iccCount = count;
      iccChunks.add(sequence);
    }
    offset += length;
    if (marker === 0xda) {
      const count = bytes[payload];
      requireValue(
        frames === 1 &&
          count > 0 &&
          count <= components &&
          length === 6 + 2 * count,
      );
      // Each scan selector must name a distinct frame component.
      const selectors = Array.from(
        { length: count },
        (_, i) => bytes[payload + 1 + 2 * i],
      );
      requireValue(
        new Set(selectors).size === count &&
          selectors.every((id) => componentIds.includes(id)),
      );
      // An interleaved scan (more than one component) codes each MCU as
      // the components' H x V data units together, at most 10 in all
      // (ITU-T T.81 Annex B.2.3). libjpeg-turbo stops on a larger MCU
      // ("Sampling factors too large for interleaved scan").
      requireValue(
        count === 1 ||
          selectors.reduce(
            (sum, id) => sum + componentBlocks[componentIds.indexOf(id)],
            0,
          ) <= 10,
      );
      // Each selector's second byte packs the DC and AC Huffman table
      // identifiers (Td/Ta, ITU-T T.81 Annex B.2.3), each 0 to 3 like
      // the DHT identifiers above; a larger nibble names a table no
      // DHT segment could define. A baseline (SOF0) scan is narrower
      // still: Table B.3 limits each of Td/Ta to 0 or 1 there.
      const tableLimit = frameMarker === 0xc0 ? 1 : 3;
      for (let i = 0; i < count; i++) {
        const tables = bytes[payload + 2 + 2 * i];
        requireValue(
          (tables >> 4) <= tableLimit && (tables & 0x0f) <= tableLimit,
        );
      }
      // The last three header bytes hold the spectral selection Ss/Se and
      // the successive-approximation bits Ah/Al (ITU-T T.81 Annex B.2.3,
      // G.1.1.1). A progressive (SOF2) scan codes either the DC band alone
      // (Ss = Se = 0) or one AC band of a single component
      // (1 <= Ss <= Se <= 63); a refinement scan adds exactly one bit
      // (Al = Ah - 1), and Al runs 0 to 13. libjpeg-turbo stops on any
      // other combination ("Invalid progressive parameters"). Sequential
      // decoders only warn about these bytes, so they stay unchecked there.
      if (frameMarker === 0xc2) {
        const ss = bytes[payload + 1 + 2 * count];
        const se = bytes[payload + 2 + 2 * count];
        const ah = bytes[payload + 3 + 2 * count] >> 4;
        const al = bytes[payload + 3 + 2 * count] & 0x0f;
        requireValue(
          (ss === 0 ? se === 0 : ss <= se && se <= 63 && count === 1) &&
            (ah === 0 || al === ah - 1) &&
            al <= 13,
        );
      }
      scans++;
      let entropy = 0;
      let expectedRestart = 0;
      // Stuffed bytes and restart markers belong to the scan. Every other marker
      // resumes the bounded segment parser, including later progressive scans.
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          entropy++;
          continue;
        }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        requireValue(next < bytes.length);
        if (bytes[next] === 0) {
          entropy++;
          offset = next + 1;
        } else if (bytes[next] >= 0xd0 && bytes[next] <= 0xd7) {
          // Restart markers exist only under a DRI restart interval, and
          // cycle RST0 to RST7 within each scan (ITU-T T.81 Annex B.2.1):
          // a marker with no interval, or out of sequence, is not a scan
          // a decoder can resynchronise from the way the interval promises.
          requireValue(
            restartInterval > 0 && bytes[next] === 0xd0 + expectedRestart,
          );
          expectedRestart = (expectedRestart + 1) % 8;
          entropy++;
          offset = next + 1;
        } else break;
      }
      requireValue(entropy > 0);
    }
  }
  throw new SocialMediaError("SOCIAL_MEDIA_INVALID");
}

function png(bytes: Uint8Array): Measurement {
  requireValue(
    bytes.length >= 45 &&
      [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value),
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
    let value = initial;
    for (let bit = 0; bit < 8; bit++)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  let offset = 8;
  let count = 0;
  let width = 0;
  let height = 0;
  let color = 0;
  let depth = 0;
  let palette = false;
  let paletteEntries = 0;
  let transparency = false;
  const singletons = new Set<string>();
  const suggestedPalettes = new Set<string>();
  const hdrExif = new Set<string>();
  let imageData = 0;
  let dataStarted = false;
  let dataEnded = false;
  while (offset < bytes.length) {
    requireValue(++count <= 4096 && offset + 12 <= bytes.length);
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    const start = offset + 8;
    const end = start + length;
    requireValue(
      length <= 0x7fffffff &&
        end + 4 <= bytes.length &&
        /^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type),
    );
    requireValue(
      !["acTL", "fcTL", "fdAT"].includes(type),
      "SOCIAL_MEDIA_ANIMATED_IMAGE_UNSUPPORTED",
      415,
    );
    let crc = 0xffffffff;
    for (let at = offset + 4; at < end; at++)
      crc = crcTable[(crc ^ bytes[at]) & 0xff] ^ (crc >>> 8);
    requireValue((crc ^ 0xffffffff) >>> 0 === view.getUint32(end));
    if (type === "IHDR") {
      requireValue(count === 1 && length === 13);
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      imageDimensions(width, height);
      requireValue(width <= 0x7fffffff && height <= 0x7fffffff);
      depth = bytes[start + 8];
      color = bytes[start + 9];
      const depths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      requireValue(
        Object.hasOwn(depths, color) &&
          depths[color].includes(depth) &&
          bytes[start + 10] === 0 &&
          bytes[start + 11] === 0 &&
          bytes[start + 12] <= 1,
      );
    } else {
      requireValue(count > 1 && width > 0);
      if (type === "PLTE") {
        // tRNS and bKGD follow PLTE even when PLTE is only a suggested palette
        // (truecolour); one already seen makes this PLTE misplaced.
        requireValue(
          !palette &&
            !transparency &&
            !singletons.has("bKGD") &&
            !dataStarted &&
            color !== 0 &&
            color !== 4 &&
            length > 0 &&
            length % 3 === 0 &&
            length <= 768 &&
            (color !== 3 || length / 3 <= 2 ** depth),
        );
        palette = true;
        paletteEntries = length / 3;
      } else if (type === "tRNS") {
        // tRNS (ISO/IEC 15948) declares transparency the colour type does
        // not already carry: a 2-byte grey sample for type 0, three 2-byte
        // RGB samples for type 2, or one alpha byte per palette entry for
        // type 3. Types 4 and 6 have an alpha channel and must not carry
        // it. It appears at most once, after PLTE and before IDAT.
        requireValue(
          !transparency &&
            !dataStarted &&
            (color === 0
              ? length === 2
              : color === 2
                ? length === 6
                : color === 3 &&
                  palette &&
                  length >= 1 &&
                  length <= paletteEntries),
        );
        // PNG3 section 11.3.1.1 requires decoders to mask unused high
        // sample bits. They do not make the image structurally invalid.
        transparency = true;
      } else if (
        ["gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "hIST", "pHYs", "tIME", "oFFs", "sTER"].includes(type)
      ) {
        // Known singleton ancillary chunks (ISO/IEC 15948): each appears at
        // most once, with a fixed length (or one the colour type fixes) and
        // a fixed place relative to PLTE/IDAT. The colour chunks precede
        // PLTE; bKGD/hIST follow it; all but tIME precede IDAT. Treating
        // them as generic ancillary let duplicated, misplaced or truncated
        // colour metadata measure as a valid PNG.
        requireValue(!singletons.has(type));
        singletons.add(type);
        if (type === "tIME") {
          // A real calendar date, not just field ranges: the day must
          // exist in that month of that year, so February 31 and
          // April 31 are refused and February 29 only passes in a
          // leap year (the mods preview checker applies the same rule).
          const year = (bytes[start] << 8) | bytes[start + 1];
          const leapYear =
            year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
          const daysInMonth =
            [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
              bytes[start + 2] - 1
            ] ?? 0;
          requireValue(
            length === 7 &&
              bytes[start + 2] >= 1 && bytes[start + 2] <= 12 &&
              bytes[start + 3] >= 1 && bytes[start + 3] <= daysInMonth &&
              bytes[start + 4] <= 23 &&
              bytes[start + 5] <= 59 &&
              bytes[start + 6] <= 60,
          );
        } else if (type === "bKGD" || type === "hIST") {
          requireValue(!dataStarted && (color !== 3 || palette));
          if (type === "hIST") {
            requireValue(palette && length === paletteEntries * 2);
          } else if (color === 3) {
            requireValue(length === 1 && bytes[start] < paletteEntries);
          } else {
            requireValue(length === (color === 0 || color === 4 ? 2 : 6));
            // PNG3 section 11.3.4.1 likewise ignores unused high sample bits.
          }
        } else if (type === "pHYs") {
          requireValue(
            !dataStarted && length === 9 && bytes[start + 8] <= 1,
          );
        } else if (type === "oFFs" || type === "sTER") {
          // PNG extension chunks (the mods preview checker enforces the
          // same rule): oFFs carries signed x/y offsets and a unit byte
          // (0 = pixel, 1 = micrometre) in nine bytes; sTER carries one
          // stereoscopic mode byte (0 or 1). Both are singletons that
          // precede IDAT, so a duplicated, misplaced or malformed one
          // must not measure as a valid PNG.
          requireValue(
            !dataStarted &&
              (type === "oFFs"
                ? length === 9 && bytes[start + 8] <= 1
                : length === 1 && bytes[start] <= 1),
          );
        } else {
          requireValue(!palette && !dataStarted);
          if (type === "gAMA") requireValue(length === 4);
          else if (type === "cHRM") requireValue(length === 32);
          else if (type === "sRGB")
            requireValue(length === 1 && bytes[start] <= 3);
          else if (type === "iCCP") {
            // Profile name (1-79 printable Latin-1 bytes, no leading,
            // trailing or consecutive spaces -- the PNG keyword rule the
            // text chunks below and mods/check.mjs already enforce), a
            // null separator, compression method 0, then the profile.
            const separator = bytes.indexOf(0, start);
            const name = bytes.subarray(start, separator);
            requireValue(
              separator > start &&
                separator - start <= 79 &&
                separator + 2 < end &&
                bytes[separator + 1] === 0 &&
                name.every(
                  (byte, i) =>
                    ((byte >= 32 && byte <= 126) || byte >= 161) &&
                    !(byte === 32 && (i === 0 || i === name.length - 1 || name[i - 1] === 32)),
                ),
            );
          } else {
            // sBIT: one significant-bits byte per channel, 1..bit depth
            // (palette entries are 8-bit, so type 3 allows 1..8).
            const channels = color === 0 ? 1 : color === 4 ? 2 : color === 6 ? 4 : 3;
            const limit = color === 3 ? 8 : depth;
            requireValue(
              length === channels &&
                bytes
                  .subarray(start, end)
                  .every((value) => value >= 1 && value <= limit),
            );
          }
        }
        if (dataStarted) dataEnded = true;
      } else if (["cICP", "mDCV", "cLLI", "eXIf"].includes(type)) {
        // PNG third-edition HDR/EXIF ancillary chunks: each appears at most
        // once, cICP/mDCV/cLLI precede PLTE and IDAT, and eXIf precedes
        // IDAT. Their payloads have fixed shapes (cICP 4 bytes with matrix
        // coefficients 0 for RGB and a 0/1 range flag, mDCV 24 bytes with
        // chromaticities stored x50000, cLLI 8 bytes, eXIf a TIFF header),
        // so duplicated, misplaced or truncated metadata must not measure
        // as a valid PNG.
        requireValue(!hdrExif.has(type) && !dataStarted);
        hdrExif.add(type);
        if (type === "eXIf") {
          requireValue(length >= 8);
          const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
          const big = bytes[start] === 0x4d && bytes[start + 1] === 0x4d;
          requireValue(little || big);
          const ifd = little
            ? view.getUint32(start + 4, true)
            : view.getUint32(start + 4);
          requireValue(
            (little
              ? bytes[start + 2] === 42 && bytes[start + 3] === 0
              : bytes[start + 2] === 0 && bytes[start + 3] === 42) &&
              ifd >= 8 &&
              ifd < length,
          );
        } else {
          requireValue(!palette);
          if (type === "cICP")
            requireValue(
              length === 4 && bytes[start + 2] === 0 && bytes[start + 3] <= 1,
            );
          else if (type === "cLLI") requireValue(length === 8);
          else
            requireValue(
              length === 24 &&
                Array.from({ length: 8 }, (_, i) =>
                  view.getUint16(start + 2 * i),
                ).every((value) => value <= 50000),
            );
        }
      } else if (type === "IDAT") {
        requireValue(!dataEnded && (color !== 3 || palette));
        dataStarted = true;
        imageData += length;
      } else if (type === "IEND") {
        requireValue(length === 0 && imageData > 0 && end + 4 === bytes.length);
        return { mime_type: "image/png", width, height };
      } else if (["tEXt", "zTXt", "iTXt", "sPLT"].includes(type)) {
        // Text chunks and sPLT (ISO/IEC 15948) open with a 1-79 byte
        // printable Latin-1 keyword (the palette name for sPLT): no
        // leading, trailing, or consecutive spaces, then a null separator.
        // They were previously measured as generic ancillary chunks, so a
        // missing separator, an over-long keyword, or a malformed body all
        // passed as a valid image.
        let separator = start;
        while (separator < end && bytes[separator] !== 0) separator++;
        const keyword = bytes.subarray(start, separator);
        requireValue(
          separator < end &&
            keyword.length >= 1 &&
            keyword.length <= 79 &&
            keyword.every(
              (byte) => (byte >= 32 && byte <= 126) || byte >= 161,
            ) &&
            keyword[0] !== 32 &&
            keyword[keyword.length - 1] !== 32 &&
            !keyword.some(
              (byte, i) => byte === 32 && keyword[i + 1] === 32,
            ),
        );
        const body = separator + 1;
        if (type === "zTXt") {
          // One compression-method byte (0 = deflate) and compressed text.
          requireValue(body + 1 < end && bytes[body] === 0);
        } else if (type === "iTXt") {
          // Compression flag (0/1), compression method (0), a
          // null-terminated language tag, a null-terminated UTF-8
          // translated keyword, then UTF-8 text.
          requireValue(
            body + 1 < end &&
              bytes[body] <= 1 &&
              bytes[body + 1] === 0,
          );
          let cursor = body + 2;
          while (cursor < end && bytes[cursor] !== 0) cursor++;
          requireValue(cursor < end);
          const translated = ++cursor;
          while (cursor < end && bytes[cursor] !== 0) cursor++;
          requireValue(cursor < end);
          const utf8 = new TextDecoder("utf-8", { fatal: true });
          try {
            utf8.decode(bytes.subarray(translated, cursor));
            // Compression flag 1: the text is DEFLATE data, not UTF-8;
            // only uncompressed text can be UTF-8-validated directly.
            if (bytes[body] === 0)
              utf8.decode(bytes.subarray(cursor + 1, end));
          } catch {
            requireValue(false);
          }
        } else if (type === "sPLT") {
          // A suggested palette precedes IDAT, its name is unique among
          // sPLT chunks, and the entries after the 8/16 sample-depth byte
          // are whole 6-byte (8-bit) or 10-byte (16-bit) RGBA+frequency
          // records.
          const name = ascii(bytes, start, keyword.length);
          const entry = bytes[body] === 8 ? 6 : bytes[body] === 16 ? 10 : 0;
          requireValue(
            !dataStarted &&
              !suggestedPalettes.has(name) &&
              entry > 0 &&
              end - body - 1 >= entry &&
              (end - body - 1) % entry === 0,
          );
          suggestedPalettes.add(name);
        }
        if (dataStarted) dataEnded = true;
      } else {
        requireValue(type[0] === type[0].toLowerCase());
        if (dataStarted) dataEnded = true;
      }
    }
    offset = end + 4;
  }
  throw new SocialMediaError("SOCIAL_MEDIA_INVALID");
}

function webp(bytes: Uint8Array): Measurement {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireValue(
    bytes.length >= 20 &&
      ascii(bytes, 0, 4) === "RIFF" &&
      ascii(bytes, 8, 4) === "WEBP" &&
      view.getUint32(4, true) + 8 === bytes.length,
  );
  let offset = 12;
  let count = 0;
  let canvas: { width: number; height: number } | undefined;
  let frame: { width: number; height: number } | undefined;
  let featureFlags = 0;
  let lossless = false;
  let losslessAlpha = false;
  const extended = new Set<string>();
  while (offset < bytes.length) {
    requireValue(++count <= 4096 && offset + 8 <= bytes.length);
    const type = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    requireValue(end + (length & 1) <= bytes.length);
    if (length & 1) requireValue(bytes[end] === 0);
    requireValue(
      type !== "ANIM" && type !== "ANMF",
      "SOCIAL_MEDIA_ANIMATED_IMAGE_UNSUPPORTED",
      415,
    );
    if (type === "VP8X") {
      requireValue(count === 1 && length === 10 && !canvas);
      requireValue(
        !(bytes[start] & 0x02),
        "SOCIAL_MEDIA_ANIMATED_IMAGE_UNSUPPORTED",
        415,
      );
      requireValue(
        !(bytes[start] & 0xc1) &&
          bytes[start + 1] === 0 &&
          bytes[start + 2] === 0 &&
          bytes[start + 3] === 0,
      );
      featureFlags = bytes[start];
      const u24 = (at: number) =>
        bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
      canvas = imageDimensions(u24(start + 4) + 1, u24(start + 7) + 1);
    } else if (type === "VP8 ") {
      requireValue(!frame && length > 10);
      const tag =
        bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16);
      requireValue(
        !(tag & 1) &&
          tag & 0x10 &&
          ((tag >>> 1) & 7) <= 3 &&
          tag >>> 5 <= length - 10 &&
          bytes[start + 3] === 0x9d &&
          bytes[start + 4] === 0x01 &&
          bytes[start + 5] === 0x2a,
      );
      frame = imageDimensions(
        view.getUint16(start + 6, true) & 0x3fff,
        view.getUint16(start + 8, true) & 0x3fff,
      );
    } else if (type === "VP8L") {
      requireValue(!frame && length > 5 && bytes[start] === 0x2f);
      const bits = view.getUint32(start + 1, true);
      requireValue(bits >>> 29 === 0);
      lossless = true;
      losslessAlpha = ((bits >>> 28) & 1) === 1;
      frame = imageDimensions(
        (bits & 0x3fff) + 1,
        ((bits >>> 14) & 0x3fff) + 1,
      );
    } else if (["ICCP", "ALPH", "EXIF", "XMP "].includes(type)) {
      // Only the reconstruction and colour chunks have a mandatory
      // order: the colour profile and the alpha bitstream belong before
      // the frame chunk. Metadata (EXIF/XMP) may sit on either side of
      // it (RFC 9649 section 2.7). Each may appear at most once.
      // A zero-length chunk satisfies its VP8X flag below while carrying
      // nothing to decode: an empty ALPH has not even its one-byte alpha
      // header, an empty ICCP is not a profile, and empty EXIF/XMP chunks
      // hold no metadata packet. The flag must name data that is present.
      requireValue(
        length > 0 &&
          ((type !== "ICCP" && type !== "ALPH") || !frame) &&
          !extended.has(type),
      );
      extended.add(type);
    }
    offset = end + (length & 1);
  }
  requireValue(frame && offset === bytes.length);
  requireValue(
    !canvas || (canvas.width === frame.width && canvas.height === frame.height),
  );
  if (canvas) {
    // The VP8X feature flags are the file's own index of its extended
    // chunks (WebP extended format): a flag with no chunk, or a chunk no
    // flag names, is a file decoders and metadata readers read two ways.
    // Alpha is the sharp case: a lossy frame carries it in an ALPH chunk,
    // a lossless frame in its own bitstream, never both.
    requireValue(((featureFlags & 0x20) !== 0) === extended.has("ICCP"));
    requireValue(((featureFlags & 0x08) !== 0) === extended.has("EXIF"));
    requireValue(((featureFlags & 0x04) !== 0) === extended.has("XMP "));
    requireValue(
      lossless
        ? !extended.has("ALPH") &&
            ((featureFlags & 0x10) !== 0) === losslessAlpha
        : ((featureFlags & 0x10) !== 0) === extended.has("ALPH"),
    );
  } else {
    // Without a VP8X chunk this is the simple format, which holds the
    // frame chunk alone; extended chunks have no flags to declare them.
    requireValue(extended.size === 0);
  }
  return { mime_type: "image/webp", ...frame };
}

interface Box {
  type: string;
  start: number;
  data: number;
  end: number;
}

/** AAC-LC sampling rates by AudioSpecificConfig index (ISO 14496-3), 0 to 12.
 * Indexes 13 and 14 are reserved and 15 an explicit rate; none is read. */
const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000,
  11025, 8000, 7350,
];

/** The most media an AAC-LC priming trim skips, in samples: ffmpeg's encoder
 * delays 1024 samples, fdk-aac 2048 and Apple's 2112. */
const AAC_PRIMING_SAMPLES = 2112;

/** Deliberately supports progressive, self-contained MP4 with one video track.
 * A single unit-rate composition-delay edit must preserve every sample interval,
 * and on an audio track it may only skip AAC-LC priming, timed in samples.
 * Other edits, fragments, transforms and unbounded tables remain unsupported. */
class Mp4Inspection {
  private readonly view: DataView;
  private boxCount = 0;
  private tableEntries = 0;
  private readonly occupied: { start: number; end: number }[] = [];
  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private u32(at: number) {
    return this.view.getUint32(at);
  }
  private u64(at: number) {
    const value = this.view.getBigUint64(at);
    requireValue(value <= BigInt(Number.MAX_SAFE_INTEGER));
    return Number(value);
  }
  private boxes(start: number, end: number): Box[] {
    const result: Box[] = [];
    while (start < end) {
      requireValue(++this.boxCount <= 4096 && end - start >= 8);
      const shortSize = this.u32(start);
      let header = 8;
      let size = shortSize;
      if (shortSize === 1) {
        requireValue(end - start >= 16);
        header = 16;
        size = this.u64(start + 8);
      } else if (shortSize === 0) size = end - start;
      requireValue(size >= header && size <= end - start);
      result.push({
        type: ascii(this.bytes, start + 4, 4),
        start,
        data: start + header,
        end: start + size,
      });
      start += size;
    }
    requireValue(start === end);
    return result;
  }
  private one(boxes: Box[], type: string) {
    const selected = boxes.filter((box) => box.type === type);
    requireValue(selected.length === 1);
    return selected[0];
  }
  private full(box: Box, minimum: number, versions = [0]) {
    requireValue(
      box.end - box.data >= minimum && versions.includes(this.bytes[box.data]),
    );
    return this.bytes[box.data];
  }
  private time(box: Box, movie: boolean) {
    const version = this.full(box, 4, [0, 1]);
    this.full(box, version === 0 ? (movie ? 100 : 24) : movie ? 112 : 36, [
      version,
    ]);
    const timescale = this.u32(box.data + (version === 0 ? 12 : 20));
    const ticks =
      version === 0 ? this.u32(box.data + 16) : this.u64(box.data + 24);
    requireValue(timescale > 0 && ticks > 0 && ticks !== 0xffffffff);
    return { timescale, ticks };
  }
  private table(box: Box, entrySize: number) {
    this.full(box, 8);
    const count = this.u32(box.data + 4);
    this.tableEntries += count;
    requireValue(
      this.tableEntries <= 200_000 &&
        box.end - box.data === 8 + count * entrySize,
    );
    return count;
  }
  /** Decoded samples per AAC-LC frame, when media ticks use the codec's
   * sampling rate. Both values come from the entry's AudioSpecificConfig. */
  private aacFrameSamples(entry: Box, timescale: number) {
    if (entry.type !== "mp4a" || entry.end - entry.data < 28) return undefined;
    const configs = this.boxes(entry.data + 28, entry.end).filter(
      (box) => box.type === "esds",
    );
    if (configs.length !== 1) return undefined;
    const config = configs[0];
    if (config.end - config.data < 4 || this.u32(config.data) !== 0)
      return undefined;
    // ISO 14496-1 descriptors: a one-byte tag, then a size of up to four
    // 7-bit groups, most significant first, each but the last flagged 0x80.
    const descriptor = (at: number, end: number) => {
      if (at + 2 > end) return undefined;
      const tag = this.bytes[at++];
      let size = 0;
      let group = 0x80;
      for (let i = 0; i < 4 && group & 0x80; i++) {
        if (at >= end) return undefined;
        group = this.bytes[at++];
        size = (size << 7) | (group & 0x7f);
      }
      if (group & 0x80) return undefined;
      const start = at;
      return start + size <= end
        ? { tag, start, end: start + size }
        : undefined;
    };
    const stream = descriptor(config.data + 4, config.end);
    // The ES_Descriptor's flags byte follows its 2-byte ID; a URL flag would
    // add a string with no set length.
    if (stream?.tag !== 0x03 || stream.end - stream.start < 3) return undefined;
    const flags = this.bytes[stream.start + 2];
    if (flags & 0x40) return undefined;
    const decoder = descriptor(
      stream.start + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0),
      stream.end,
    );
    // objectTypeIndication 0x40 is MPEG-4 Audio; its 13 fixed bytes precede
    // the DecoderSpecificInfo, whose first five bits are the audio object type
    // and next four the sampling rate index.
    if (decoder?.tag !== 0x04 || this.bytes[decoder.start] !== 0x40)
      return undefined;
    const specific = descriptor(decoder.start + 13, decoder.end);
    if (
      specific?.tag !== 0x05 ||
      specific.end - specific.start < 2 ||
      this.bytes[specific.start] >> 3 !== 2
    )
      return undefined;
    const configByte = this.bytes[specific.start + 1];
    const rateIndex =
      ((this.bytes[specific.start] & 0x07) << 1) | (configByte >> 7);
    if (AAC_SAMPLE_RATES[rateIndex] !== timescale) return undefined;
    return configByte & 0x04 ? 960 : 1024; // GASpecificConfig.frameLengthFlag
  }
  private samples(
    stbl: Box[],
    mdhdTicks: number,
    mdats: Box[],
    editStart?: number,
    aacFrameSamples?: number,
    trimmedAudio = false,
  ) {
    const stsz = this.one(stbl, "stsz");
    this.full(stsz, 12);
    const sampleSize = this.u32(stsz.data + 4);
    const samples = this.u32(stsz.data + 8);
    this.tableEntries += samples;
    requireValue(
      samples > 0 &&
        this.tableEntries <= 200_000 &&
        stsz.end - stsz.data === 12 + (sampleSize ? 0 : samples * 4),
    );
    const stts = this.one(stbl, "stts");
    const timingCount = this.table(stts, 8);
    let countedSamples = 0;
    let ticks = 0;
    const durations: number[] = [];
    for (let i = 0; i < timingCount; i++) {
      const count = this.u32(stts.data + 8 + i * 8);
      const delta = this.u32(stts.data + 12 + i * 8);
      requireValue(count > 0 && delta > 0);
      if (aacFrameSamples !== undefined) {
        // FFmpeg can shorten the last packet to omit encoder padding.
        const lastPacket = i === timingCount - 1 && count === 1;
        requireValue(
          delta === aacFrameSamples || (lastPacket && delta < aacFrameSamples),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
      }
      countedSamples += count;
      ticks += count * delta;
      requireValue(Number.isSafeInteger(ticks));
      if (editStart !== undefined) {
        requireValue(countedSamples <= samples);
        for (let j = 0; j < count; j++) durations.push(delta);
      }
    }
    requireValue(countedSamples === samples && ticks === mdhdTicks);
    if (editStart !== undefined && !stbl.some((box) => box.type === "ctts")) {
      // ffmpeg writes a unit-rate edit list for video even without a B-frame
      // delay (`-bf 0`, baseline, zerolatency, ultrafast, mpeg4): its media time
      // is 0 and the file has no ctts box. Such an edit delays nothing. Each
      // sample presents as it decodes, and the timing loop above has shown those
      // decode intervals run exactly from 0 to mdhdTicks, which is the whole
      // edit. Any other start would skip leading media that nothing offsets.
      requireValue(editStart === 0);
    } else if (editStart !== undefined) {
      const ctts = this.one(stbl, "ctts");
      const entries = this.table(ctts, 8);
      requireValue(this.u32(ctts.data) === 0 && entries > 0);
      const presentation: number[] = [];
      let sample = 0,
        decode = 0;
      for (let i = 0; i < entries; i++) {
        const count = this.u32(ctts.data + 8 + i * 8);
        const offset = this.u32(ctts.data + 12 + i * 8);
        requireValue(count > 0 && sample + count <= samples);
        for (let j = 0; j < count; j++) {
          const start = decode + offset;
          requireValue(Number.isSafeInteger(start));
          presentation.push(start);
          decode += durations[sample++];
        }
      }
      requireValue(sample === samples);
      // A sample presents from its composition time until the next one in
      // presentation order. Its own stts delta is a decode-order step: with
      // B-frames that step belongs to another presentation slot whenever the
      // steps are uneven (29.97 fps on a 600 clock, or a held frame in
      // variable frame rate). So tile the sorted composition times from the
      // edit start to its end, and require the slots to use exactly the
      // stts durations, in any order.
      presentation.sort((a, b) => a - b);
      const end = editStart + mdhdTicks;
      requireValue(Number.isSafeInteger(end) && presentation[0] === editStart);
      const slots = presentation.map((start, i) =>
        (i + 1 < presentation.length ? presentation[i + 1] : end) - start,
      );
      const steps = [...durations].sort((a, b) => a - b);
      slots.sort((a, b) => a - b);
      requireValue(slots.every((slot, i) => slot === steps[i]));
    }
    if (trimmedAudio) {
      // A trimmed AAC track presents its samples as they decode: the edit
      // only skips priming, so a composition offset would move audio outside
      // the measured duration. ffmpeg writes no ctts for AAC; refuse any
      // nonzero offset rather than silently ignore it. All-zero offsets
      // change nothing, so they still measure.
      const cttsBoxes = stbl.filter((box) => box.type === "ctts");
      requireValue(cttsBoxes.length <= 1);
      if (cttsBoxes.length === 1) {
        const ctts = cttsBoxes[0];
        const entries = this.table(ctts, 8);
        requireValue(this.u32(ctts.data) === 0 && entries > 0);
        // Like the video branch above, the counts must tile exactly every
        // sample: a table claiming 1 of 88 samples, none of them, or 200 of
        // them is not a composition table for this track. Offsets alone say
        // nothing about coverage.
        let covered = 0;
        for (let i = 0; i < entries; i++) {
          const count = this.u32(ctts.data + 8 + i * 8);
          requireValue(count > 0 && this.u32(ctts.data + 12 + i * 8) === 0);
          covered += count;
          requireValue(covered <= samples);
        }
        requireValue(covered === samples);
      }
    }
    const offsets = stbl.filter((box) => ["stco", "co64"].includes(box.type));
    requireValue(offsets.length === 1);
    const offsetBox = offsets[0];
    const wide = offsetBox.type === "co64";
    const chunks = this.table(offsetBox, wide ? 8 : 4);
    const stsc = this.one(stbl, "stsc");
    const mappings = this.table(stsc, 12);
    requireValue(chunks > 0 && mappings > 0);
    const map: { first: number; count: number }[] = [];
    for (let i = 0; i < mappings; i++) {
      const at = stsc.data + 8 + i * 12;
      const first = this.u32(at);
      const count = this.u32(at + 4);
      requireValue(
        first <= chunks &&
          (i === 0 ? first === 1 : first > map[i - 1].first) &&
          count > 0 &&
          count <= samples &&
          this.u32(at + 8) === 1,
      );
      map.push({ first, count });
    }
    let sample = 0;
    let mapping = 0;
    for (let chunk = 1; chunk <= chunks; chunk++) {
      if (mapping + 1 < map.length && chunk === map[mapping + 1].first)
        mapping++;
      const count = map[mapping].count;
      requireValue(sample + count <= samples);
      let size = 0;
      for (let i = 0; i < count; i++) {
        const length = sampleSize || this.u32(stsz.data + 12 + sample * 4);
        requireValue(length > 0);
        size += length;
        sample++;
      }
      const at = offsetBox.data + 8 + (chunk - 1) * (wide ? 8 : 4);
      const start = wide ? this.u64(at) : this.u32(at);
      const end = start + size;
      requireValue(
        Number.isSafeInteger(end) &&
          mdats.some((mdat) => start >= mdat.data && end <= mdat.end),
      );
      this.occupied.push({ start, end });
    }
    requireValue(sample === samples);
  }
  inspect(): Measurement {
    const top = this.boxes(0, this.bytes.length);
    requireValue(
      top[0]?.type === "ftyp" && !top.some((box) => box.type === "moof"),
    );
    const ftyp = this.one(top, "ftyp");
    requireValue(ftyp.end - ftyp.data >= 8 && (ftyp.end - ftyp.data) % 4 === 0);
    const brands = [ascii(this.bytes, ftyp.data, 4)];
    for (let at = ftyp.data + 8; at < ftyp.end; at += 4)
      brands.push(ascii(this.bytes, at, 4));
    requireValue(
      [
        "isom",
        "iso2",
        "iso3",
        "iso4",
        "iso5",
        "iso6",
        "mp41",
        "mp42",
        "avc1",
      ].includes(brands[0]) &&
        !brands.some((brand) =>
          /^(avif|avis|mif1|msf1|heic|heix|hevc|hevx)$/.test(brand),
        ),
    );
    const mdats = top.filter(
      (box) => box.type === "mdat" && box.end > box.data,
    );
    requireValue(mdats.length > 0);
    const moov = this.one(top, "moov");
    const movie = this.boxes(moov.data, moov.end);
    requireValue(!movie.some((box) => box.type === "mvex"));
    const movieTime = this.time(this.one(movie, "mvhd"), true);
    const tracks = movie.filter((box) => box.type === "trak");
    requireValue(tracks.length > 0 && tracks.length <= 16);
    let video: { width: number; height: number } | undefined;
    let longestTrack = 0;
    const trackIds = new Set<number>();
    for (const track of tracks) {
      const children = this.boxes(track.data, track.end);
      const edits = children.filter((box) => box.type === "edts");
      requireValue(
        edits.length <= 1,
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
      const tkhd = this.one(children, "tkhd");
      const version = this.full(tkhd, 4, [0, 1]);
      this.full(tkhd, version ? 96 : 84, [version]);
      // track_ID (ISO/IEC 14496-12) names the track for every reference
      // to it, so it is never zero and never shared by two tracks.
      const trackId = this.u32(tkhd.data + (version ? 20 : 12));
      requireValue(trackId > 0 && !trackIds.has(trackId));
      trackIds.add(trackId);
      const trackTicks = version
        ? this.u64(tkhd.data + 28)
        : this.u32(tkhd.data + 20);
      requireValue(trackTicks > 0 && trackTicks <= movieTime.ticks);
      longestTrack = Math.max(longestTrack, trackTicks);
      const mdia = this.one(children, "mdia");
      const media = this.boxes(mdia.data, mdia.end);
      const mediaTime = this.time(this.one(media, "mdhd"), false);
      const handler = this.one(media, "hdlr");
      this.full(handler, 24);
      const kind = ascii(this.bytes, handler.data + 8, 4);
      requireValue(kind === "vide" || kind === "soun");
      const minf = this.one(media, "minf");
      const info = this.boxes(minf.data, minf.end);
      const dinf = this.one(info, "dinf");
      const dref = this.one(this.boxes(dinf.data, dinf.end), "dref");
      this.full(dref, 8);
      const references = this.boxes(dref.data + 8, dref.end);
      requireValue(this.u32(dref.data + 4) === 1 && references.length === 1);
      const self = references[0];
      requireValue(
        self.type === "url " &&
          self.end - self.data === 4 &&
          this.u32(self.data) === 1,
      );
      const stbl = this.one(info, "stbl");
      const tables = this.boxes(stbl.data, stbl.end);
      const stsd = this.one(tables, "stsd");
      this.full(stsd, 8);
      const descriptions = this.boxes(stsd.data + 8, stsd.end);
      requireValue(this.u32(stsd.data + 4) === 1 && descriptions.length === 1);
      const entry = descriptions[0];
      requireValue(
        entry.end - entry.data >= 8 &&
          this.view.getUint16(entry.data + 6) === 1,
      );
      let edit: Box | undefined;
      let editStart = 0;
      if (edits.length) {
        const entries = this.boxes(edits[0].data, edits[0].end);
        requireValue(entries.length === 1 && entries[0].type === "elst");
        edit = entries[0];
        this.full(edit, 20);
        editStart = this.view.getInt32(edit.data + 12);
      }
      // An edit that starts past media time 0 skips leading media. On an audio
      // track that is the priming trim ffmpeg writes for every AAC encode: it
      // skips only the samples the encoder delayed, so it hides nothing to
      // hear, and the measured duration stays the movie's. ffmpeg 4 keeps the
      // whole media duration in tkhd; 7 and later write the edit's own there.
      // An edit from media time 0 delays nothing, whatever the track.
      const trimmedAudio = kind === "soun" && editStart > 0;
      if (!trimmedAudio)
        requireValue(
          Math.abs(
            trackTicks -
              (mediaTime.ticks * movieTime.timescale) / mediaTime.timescale,
          ) <= 1,
        );
      const frameSamples = trimmedAudio
        ? this.aacFrameSamples(entry, mediaTime.timescale)
        : undefined;
      if (trimmedAudio)
        requireValue(
          frameSamples !== undefined,
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
      if (edit) {
        const segment = BigInt(this.u32(edit.data + 8));
        const movieTicks = BigInt(movieTime.timescale);
        const numerator = BigInt(mediaTime.ticks) * movieTicks;
        const divisor = BigInt(mediaTime.timescale);
        const roundedUp = (numerator + divisor - 1n) / divisor;
        const oneEdit =
          edit.end - edit.data === 20 &&
          this.u32(edit.data) === 0 &&
          this.u32(edit.data + 4) === 1 &&
          editStart >= 0 &&
          this.u32(edit.data + 16) === 0x10000;
        if (trimmedAudio) {
          // The edit has to be the encoder's priming trim: it starts within the
          // samples an AAC-LC encoder delays (a later start hides leading
          // audio) and presents at least one sample. Its end, `segment` movie
          // ticks later, is within one movie tick's worth of samples of the
          // media's end (a shorter one hides trailing audio, a longer one
          // presents media the track does not have); ffmpeg rounds the edit and
          // the track duration separately, so that much slack is real. The
          // track duration is the edit's (7 and later) or the whole media's
          // (4), to within the movie tick each of them is rounded to.
          const duration = BigInt(trackTicks);
          const near = (a: bigint, b: bigint) => a - 1n <= b && b <= a + 1n;
          const tick = BigInt(mediaTime.timescale);
          const end =
            segment * tick - BigInt(mediaTime.ticks - editStart) * movieTicks;
          requireValue(
            oneEdit &&
              editStart <= AAC_PRIMING_SAMPLES &&
              mediaTime.ticks > editStart &&
              end >= -tick &&
              end <= tick &&
              (near(duration, segment) || near(duration, roundedUp)),
            "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
            415,
          );
        } else
          requireValue(
            oneEdit &&
              segment === BigInt(trackTicks) &&
              BigInt(trackTicks) === roundedUp,
            "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
            415,
          );
      }
      if (kind === "vide") {
        requireValue(!video && (this.u32(tkhd.data) & 1) === 1);
        requireValue(entry.end - entry.data >= 78);
        const configs: Record<string, string> = {
          avc1: "avcC",
          avc3: "avcC",
          hvc1: "hvcC",
          hev1: "hvcC",
          mp4v: "esds",
          av01: "av1C",
          vp09: "vpcC",
        };
        requireValue(Object.hasOwn(configs, entry.type));
        const details = this.boxes(entry.data + 78, entry.end);
        const config = this.one(details, configs[entry.type]);
        requireValue(
          config.end - config.data >=
            (config.type === "hvcC" ? 23 : config.type === "avcC" ? 7 : 4),
        );
        if (config.type === "avcC" || config.type === "hvcC")
          requireValue(this.bytes[config.data] === 1);
        const pixelAspect = details.filter((box) => box.type === "pasp");
        requireValue(
          pixelAspect.length <= 1 &&
            pixelAspect.every(
              (box) =>
                box.end - box.data === 8 &&
                this.u32(box.data) > 0 &&
                this.u32(box.data) === this.u32(box.data + 4),
            ) &&
            !details.some((box) => box.type === "clap"),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
        const dimensions = imageDimensions(
          this.view.getUint16(entry.data + 24),
          this.view.getUint16(entry.data + 26),
        );
        const matrix = tkhd.data + (version ? 52 : 40);
        const identityMatrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
        requireValue(
          identityMatrix.every(
            (value, i) => this.u32(matrix + i * 4) === value,
          ),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
        const at = tkhd.data + (version ? 88 : 76);
        requireValue(
          this.u32(at) === dimensions.width * 65536 &&
            this.u32(at + 4) === dimensions.height * 65536,
        );
        video = dimensions;
      }
      // The audio trim is bounded as AAC-LC priming, and samples() refuses
      // any nonzero ctts offset on it; the presentation tiling check is for
      // a video delay. A track without an edit list presents from media time
      // 0 (editStart stays 0), like a zero-delay edit, so it is tiled too.
      this.samples(
        tables,
        mediaTime.ticks,
        mdats,
        trimmedAudio ? undefined : editStart,
        frameSamples,
        trimmedAudio,
      );
    }
    requireValue(video && longestTrack === movieTime.ticks);
    this.occupied.sort((a, b) => a.start - b.start);
    requireValue(
      this.occupied.every(
        (range, i) => i === 0 || range.start >= this.occupied[i - 1].end,
      ),
    );
    const duration = movieTime.ticks / movieTime.timescale;
    requireValue(Number.isFinite(duration) && duration > 0);
    return { mime_type: "video/mp4", ...video, duration_seconds: duration };
  }
}

function measure(bytes: Uint8Array): Measurement {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  if (bytes[0] === 137 && ascii(bytes, 1, 3) === "PNG") return png(bytes);
  if (ascii(bytes, 0, 4) === "RIFF") return webp(bytes);
  if (bytes.length >= 8 && ascii(bytes, 4, 4) === "ftyp")
    return new Mp4Inspection(bytes).inspect();
  throw new SocialMediaError("SOCIAL_MEDIA_FORMAT_UNSUPPORTED", 415);
}

/** Shared actual-byte inspection for original generation import and social export.
 * Values come from validated container bytes, never requested ratio/duration. */
export const inspectGeneratedMediaBytes = measure;

/** undefined: serve the whole snapshot; null: 416. Only one byte range is served.
 * Another range unit (MUST be ignored, RFC 9110 section 14.2) or several ranges
 * leave the field ignored rather than answering 416 to satisfiable ranges. */
function selectedRange(header: string, size: number) {
  // Range unit names are case-insensitive (RFC 9110 section 14.1), so
  // "Bytes=2-5" is the same byte range, not an unknown unit to ignore.
  if (!/^bytes=[^,]*$/i.test(header)) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  // Positions are any digit string (RFC 9110 section 14.1.1). A value past the
  // safe-integer range is still past the snapshot size, which is a safe integer:
  // a first-pos there is unsatisfiable, while a last-pos or suffix-length there
  // selects the rest or the whole snapshot (section 14.1.2), as a smaller one does.
  const start = match[1] ? Number(match[1]) : null;
  const end = match[2] ? Number(match[2]) : null;
  if (start === null) {
    if (!end || end < 1) return null;
    return { start: Math.max(0, size - end), end: size - 1 };
  }
  if (start >= size || (end !== null && end < start)) return null;
  return { start, end: Math.min(end ?? size - 1, size - 1) };
}

function privateHeaders() {
  return new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
}

export class ImmutableMediaExporter {
  private readonly origin: string;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly reader: OwnedMediaPort;
  private readonly bucket: SocialMediaBucket;
  private readonly beforeExport?: (
    receipt: SocialExportReceipt,
  ) => Promise<void>;
  private readonly afterExport?: (
    receipt: SocialExportReceipt,
  ) => Promise<void>;
  constructor(options: {
    reader: OwnedMediaPort;
    bucket: SocialMediaBucket;
    origin: string;
    maxBytes?: number;
    now?: () => number;
    beforeExport?: (receipt: SocialExportReceipt) => Promise<void>;
    afterExport?: (receipt: SocialExportReceipt) => Promise<void>;
  }) {
    let url: URL;
    try {
      url = new URL(options.origin);
    } catch {
      throw new SocialMediaError("SOCIAL_MEDIA_EXPORT_ORIGIN_INVALID", 503);
    }
    requireValue(
      url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash,
      "SOCIAL_MEDIA_EXPORT_ORIGIN_INVALID",
      503,
    );
    const configured = options.maxBytes ?? INLINE_MAX_BYTES;
    requireValue(
      Number.isSafeInteger(configured) && configured > 0,
      "SOCIAL_MEDIA_EXPORT_LIMIT_INVALID",
      503,
    );
    this.origin = url.origin;
    this.maxBytes = Math.min(configured, INLINE_MAX_BYTES);
    this.now = options.now ?? Date.now;
    this.reader = options.reader;
    this.bucket = options.bucket;
    this.beforeExport = options.beforeExport;
    this.afterExport = options.afterExport;
  }
  async prepare(
    scope: SocialScope,
    ref: ArtifactRef,
    retainUntilMs: number,
  ): Promise<ExportedMedia> {
    requireValue(
      scope && identity(scope.owner_id) && identity(scope.project_id),
      "SOCIAL_MEDIA_SCOPE_INVALID",
      403,
    );
    const ownedScope = Object.freeze({
      owner_id: scope.owner_id,
      project_id: scope.project_id,
    });
    const pinned = Object.freeze(snapshotRef(ref));
    requireValue(
      Number.isSafeInteger(retainUntilMs) &&
        retainUntilMs > this.clock() &&
        retainUntilMs <= 8.64e15,
      "SOCIAL_MEDIA_LEASE_INVALID",
    );
    let source: Awaited<ReturnType<OwnedMediaPort["read"]>>;
    try {
      source = await this.reader.read(ownedScope, pinned);
    } catch (error) {
      if (error instanceof SocialMediaError) throw error;
      throw new SocialMediaError("SOCIAL_MEDIA_SOURCE_UNAVAILABLE", 503);
    }
    requireValue(
      source &&
        source.owner_id === ownedScope.owner_id &&
        source.project_id === ownedScope.project_id &&
        source.artifact_id === pinned.artifact_id,
      "SOCIAL_MEDIA_OWNERSHIP_MISMATCH",
      403,
    );
    for (const field of PIN_FIELDS)
      requireValue(
        source[field] === pinned[field],
        "SOCIAL_MEDIA_ROOM_PIN_MISMATCH",
        409,
      );
    requireValue(
      typeof source.content_sha256 === "string" &&
        HASH.test(source.content_sha256) &&
        hashHex(source.content_sha256) === hashHex(pinned.content_sha256),
      "SOCIAL_MEDIA_INTEGRITY_FAILED",
      409,
    );
    const bytes = snapshotBytes(source.bytes, source.size_bytes, this.maxBytes);
    requireValue(
      MIMES.has(source.mime_type),
      "SOCIAL_MEDIA_FORMAT_UNSUPPORTED",
      415,
    );
    requireValue(
      typeof source.is_aigc === "boolean",
      "SOCIAL_MEDIA_PROVENANCE_INVALID",
    );
    const isAigc = source.is_aigc;
    const declaredMime = source.mime_type;
    const provenance = provenanceSnapshot(source.provenance);
    const measured = measure(bytes);
    requireValue(
      measured.mime_type === declaredMime,
      "SOCIAL_MEDIA_MIME_MISMATCH",
      409,
    );
    const checksum = await digest(bytes);
    requireValue(
      checksum === hashHex(pinned.content_sha256),
      "SOCIAL_MEDIA_INTEGRITY_FAILED",
      409,
    );
    const provenanceHash = await digest(new TextEncoder().encode(provenance));
    requireValue(retainUntilMs > this.clock(), "SOCIAL_MEDIA_LEASE_EXPIRED", 409);
    const token = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const key =
      STORAGE_PREFIX + (await digest(new TextEncoder().encode(token)));
    const metadata: Record<string, string> = {
      schema: SCHEMA,
      owner_id: ownedScope.owner_id,
      project_id: ownedScope.project_id,
      artifact_id: pinned.artifact_id,
      content_sha256: checksum,
      provenance_sha256: provenanceHash,
      is_aigc: String(isAigc),
      size_bytes: String(bytes.byteLength),
      expires_at_ms: String(retainUntilMs),
      width: String(measured.width),
      height: String(measured.height),
    };
    for (const field of PIN_FIELDS) {
      if (pinned[field] !== undefined) metadata[field] = String(pinned[field]);
    }
    if (measured.duration_seconds !== undefined)
      metadata.duration_seconds = String(measured.duration_seconds);
    const receipt: SocialExportReceipt = {
      key,
      url: this.origin + FETCH_PREFIX + token,
      scope: ownedScope,
      artifact_id: pinned.artifact_id,
      content_sha256: checksum,
      expires_at_ms: retainUntilMs,
    };
    // Persist the exact cleanup authority and its durable wake BEFORE storage.
    // A crash/lost response cannot leave a newly written snapshot untracked.
    await this.beforeExport?.(receipt);
    requireValue(retainUntilMs > this.clock(), "SOCIAL_MEDIA_LEASE_EXPIRED", 409);
    let stored: R2Object | null;
    try {
      stored = await this.bucket.put(key, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        sha256: checksum,
        httpMetadata: {
          contentType: measured.mime_type,
          cacheControl: "private, no-store",
          contentDisposition: "inline",
        },
        customMetadata: metadata,
      });
    } catch {
      throw new SocialMediaError(
        "SOCIAL_MEDIA_EXPORT_STORAGE_UNAVAILABLE",
        503,
      );
    }
    requireValue(stored, "SOCIAL_MEDIA_EXPORT_IMMUTABILITY_CONFLICT", 503);
    requireValue(
      stored.size === bytes.byteLength &&
        this.validObject(stored) &&
        stored.httpMetadata?.contentType === measured.mime_type &&
        Object.entries(metadata).every(
          ([field, value]) => stored.customMetadata?.[field] === value,
        ),
      "SOCIAL_MEDIA_EXPORT_INTEGRITY_FAILED",
      503,
    );
    await this.afterExport?.(receipt);
    return {
      ...measured,
      size_bytes: bytes.byteLength,
      content_sha256: pinned.content_sha256,
      is_aigc: isAigc,
      expires_at: new Date(retainUntilMs).toISOString(),
      artifact: { ...pinned },
      url: receipt.url,
    };
  }
  private readClock(): number | null {
    if (typeof this.now !== "function") return null;
    try {
      const now = this.now();
      return validClock(now) ? now : null;
    } catch {
      return null;
    }
  }
  private clock(): number {
    const now = this.readClock();
    requireValue(now !== null, "SOCIAL_CLOCK_INVALID", 500);
    return now;
  }
  private validObject(object: R2Object): boolean {
    const now = this.readClock();
    if (now === null) return false;
    const meta = object.customMetadata;
    if (!meta || meta.schema !== SCHEMA) return false;
    const expires = Number(meta.expires_at_ms);
    const checksum = object.checksums.sha256;
    return (
      identity(meta.owner_id) &&
      identity(meta.project_id) &&
      identity(meta.artifact_id) &&
      /^[a-f0-9]{64}$/.test(meta.content_sha256) &&
      /^[a-f0-9]{64}$/.test(meta.provenance_sha256) &&
      (meta.is_aigc === "true" || meta.is_aigc === "false") &&
      Number.isSafeInteger(expires) &&
      expires > now &&
      Number.isSafeInteger(object.size) &&
      object.size > 0 &&
      object.size <= this.maxBytes &&
      meta.size_bytes === String(object.size) &&
      MIMES.has(object.httpMetadata?.contentType ?? "") &&
      !!checksum &&
      Array.from(new Uint8Array(checksum), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("") === meta.content_sha256
    );
  }
  async serve(request: Request): Promise<Response> {
    const headers = privateHeaders();
    const missing = () =>
      new Response(null, { status: 404, headers: privateHeaders() });
    const unavailable = () =>
      new Response(null, { status: 503, headers: privateHeaders() });
    const url = new URL(request.url);
    const match = /^\/_social\/media\/([a-f0-9]{64})$/.exec(url.pathname);
    if (url.origin !== this.origin || url.search || !match) return missing();
    if (request.method !== "GET" && request.method !== "HEAD") {
      headers.set("Allow", "GET, HEAD");
      return new Response(null, { status: 405, headers });
    }
    // A lease's expiry cannot be judged without a valid clock.
    if (this.readClock() === null) return unavailable();
    const key =
      STORAGE_PREFIX + (await digest(new TextEncoder().encode(match[1])));
    let head: R2Object | null;
    try {
      head = await this.bucket.head(key);
    } catch {
      return unavailable();
    }
    if (!head || !this.validObject(head)) return missing();
    headers.set("Content-Type", head.httpMetadata!.contentType!);
    headers.set("Accept-Ranges", "bytes");
    // RFC 9110 sections 13.1.1-13.1.2 and 13.2.2: If-Match and
    // If-None-Match MUST be evaluated before the method, ahead of Range.
    // This route issues no ETag, so a specific entity-tag can never
    // match, while "*" matches this existing snapshot: an If-Match tag
    // list without "*" is a failed precondition, and If-None-Match: *
    // on GET/HEAD means the client's copy is current. A specific
    // If-None-Match tag never matches, so the snapshot is served.
    // The wildcard is the entire field value (sections 13.1.1-13.1.2),
    // never a list element: section 8.8.3 permits commas and asterisks
    // inside a quoted opaque tag, so splitting on commas would read
    // the specific tag "x,*,y" as a wildcard. Compare the whole field
    // after HTTP whitespace handling; a present non-wildcard If-Match
    // (including an empty one) stays distinct from an absent field.
    const isWildcard = (field: string) =>
      request.headers.get(field)?.replace(/^[ \t]+|[ \t]+$/g, "") === "*";
    const ifMatch = request.headers.get("If-Match");
    if (ifMatch !== null && !isWildcard("If-Match"))
      return new Response(null, { status: 412, headers });
    if (isWildcard("If-None-Match"))
      return new Response(null, { status: 304, headers });
    // RFC 9110 section 14.2: range handling is defined only for GET; a server
    // MUST ignore Range on other methods, so HEAD describes the whole snapshot.
    // Section 13.1.5 likewise requires ignoring Range when the If-Range
    // validator does not match the current representation, so a resuming
    // client never splices a slice of one representation onto another. This
    // route issues no ETag or Last-Modified validator, so no If-Range value
    // can match and any such field leaves Range ignored.
    const rangeHeader =
      request.method === "GET" && request.headers.get("If-Range") === null
        ? request.headers.get("Range")
        : null;
    const range =
      rangeHeader === null ? undefined : selectedRange(rangeHeader, head.size);
    if (range === null) {
      headers.set("Content-Range", `bytes */${head.size}`);
      return new Response(null, { status: 416, headers });
    }
    const length = range ? range.end - range.start + 1 : head.size;
    headers.set("Content-Length", String(length));
    if (range)
      headers.set(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${head.size}`,
      );
    if (request.method === "HEAD")
      return new Response(null, { status: range ? 206 : 200, headers });
    let object: R2ObjectBody | R2Object | null;
    try {
      object = await this.bucket.get(key, {
        onlyIf: { etagMatches: head.etag },
        ...(range ? { range: { offset: range.start, length } } : {}),
      });
    } catch {
      return unavailable();
    }
    if (
      !object ||
      !("body" in object) ||
      !this.validObject(head) ||
      !this.validObject(object) ||
      object.etag !== head.etag ||
      object.version !== head.version ||
      object.httpMetadata?.contentType !== head.httpMetadata?.contentType ||
      Object.entries(head.customMetadata!).some(
        ([field, value]) => object.customMetadata?.[field] !== value,
      ) ||
      (range
        ? !object.range ||
          !("offset" in object.range) ||
          !("length" in object.range) ||
          ("suffix" in object.range && object.range.suffix !== undefined) ||
          object.range.offset !== range.start ||
          object.range.length !== length
        : object.range !== undefined &&
          (!("offset" in object.range) ||
            !("length" in object.range) ||
            ("suffix" in object.range && object.range.suffix !== undefined) ||
            object.range.offset !== 0 || object.range.length !== head.size))
    ) {
      if (object && "body" in object) {
        try {
          await object.body.cancel();
        } catch {
          /* A failed body remains private. */
        }
      }
      return missing();
    }
    return new Response(object.body, { status: range ? 206 : 200, headers });
  }
}

/** Public route seam for a persisted lease; it never reads an owned source. */
export function serveSocialMedia(
  request: Request,
  bucket: R2Bucket,
  origin: string,
): Promise<Response> {
  const reader: OwnedMediaPort = {
    async read() {
      throw new SocialMediaError("SOCIAL_MEDIA_SOURCE_UNAVAILABLE", 503);
    },
  };
  return new ImmutableMediaExporter({ reader, bucket, origin }).serve(request);
}
