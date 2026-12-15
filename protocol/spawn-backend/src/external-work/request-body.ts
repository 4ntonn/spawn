import { assert, DomainError } from "../common";

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  Symbol.toStringTag,
)?.get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  "byteLength",
)?.get;

function isUint8Array(value: unknown): value is Uint8Array {
  try {
    return typedArrayTag?.call(value) === "Uint8Array";
  } catch {
    return false;
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void Promise.resolve(reader.cancel()).catch(() => {});
  } catch {}
}

function splitMediaTypeParams(header: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < header.length; index++) {
    const character = header[index]!;
    if (inQuotes && character === "\\") {
      if (index + 1 >= header.length) return null;
      current += character + header[++index];
      continue;
    }
    if (character === '"') inQuotes = !inQuotes;
    if (character === ";" && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (inQuotes) return null;
  parts.push(current);
  return parts;
}

/** RFC 9110 section 8.3.1: the type and subtype are case-insensitive, and
 * optional whitespace may surround the ";" that introduces a parameter.
 * Callers decode strictly as UTF-8, so reject non-UTF-8 or malformed charset params. */
// RFC 9110 section 5.6.3: OWS is SP / HTAB only. String.trim() also strips
// VT, FF, NBSP and other Unicode whitespace, so a Content-Type padded with
// those bytes (all legal ByteString header values) was accepted here while
// a conforming parser in the path reads a different, malformed media type
// or parameter name -- the ambiguity the checks below fail closed on.
function trimOws(value: string): string {
  return value.replace(/^[ 	]+|[ 	]+$/g, "");
}

// RFC 9110 section 5.6.2: a parameter is name "=" (token / quoted-string),
// and parameter names are case-insensitive. A malformed or repeated parameter
// is ambiguous — another parser in the path may read a different charset than
// this one — so it fails closed instead of being silently skipped. An empty
// parameter position is not malformed, though: section 5.6.6 defines
// parameters = *( OWS ";" OWS [ parameter ] ), so the parameter after each
// semicolon is optional and empty/trailing slots are skipped, while every
// nonempty parameter is still validated below.
const PARAM_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PARAM_QUOTED = /^"(?:[\t !#-\[\]-~\u0080-\u00ff]|\\[\t !-~\u0080-\u00ff])*"$/;

export function isJsonMediaType(header: string | null): boolean {
  if (typeof header !== "string" || !header) return false;
  const split = splitMediaTypeParams(header);
  if (!split) return false;
  const [mediaType, ...params] = split;
  if (trimOws(mediaType ?? "").toLowerCase() !== "application/json") return false;
  const seenParams = new Set<string>();
  for (const param of params) {
    const trimmed = trimOws(param);
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return false;
    const key = trimOws(trimmed.slice(0, eq)).toLowerCase();
    const rawValue = trimOws(trimmed.slice(eq + 1));
    if (!PARAM_TOKEN.test(key) || seenParams.has(key)) return false;
    seenParams.add(key);
    if (!PARAM_TOKEN.test(rawValue) && !PARAM_QUOTED.test(rawValue)) return false;
    if (key !== "charset") continue;
    let value = trimOws(trimmed.slice(eq + 1));
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    if (!value) return false;
    let encoding: string;
    try {
      encoding = new TextDecoder(value).encoding;
    } catch {
      return false;
    }
    if (encoding !== "utf-8") return false;
  }
  return true;
}
export async function boundedBytes(
  request: Pick<Request, "headers" | "body">,
  max: number,
): Promise<Uint8Array<ArrayBuffer>> {
  assert(
    Number.isSafeInteger(max) && max >= 0,
    "INVALID_BODY_LIMIT",
    500,
  );
  assert(
    !request.headers.get("content-encoding"),
    "ENCODED_BODY_REJECTED",
    415,
  );
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.body?.getReader();
  } catch {
    throw new DomainError("BODY_REQUIRED", 422);
  }
  assert(reader, "BODY_REQUIRED", 422);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      let item: ReadableStreamReadResult<Uint8Array>;
      try {
        item = await reader.read();
      } catch {
        // A stream that errors mid-body (a client disconnect, an aborted
        // upstream reply) is a malformed body like every other refusal
        // here: fail closed with the DomainError instead of leaking the
        // raw stream error to the route.
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      if (!item || typeof item !== "object") {
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      if (item.done) break;
      // The byte cap alone never trips on empty chunks, so a stream of
      // them would be read without bound. More than max + 1 chunks cannot
      // carry a body within the cap without empty-chunk padding.
      if (chunks.length > max) {
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      const value = item.value;
      if (!isUint8Array(value)) {
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      let chunkLength: unknown;
      try {
        chunkLength = typedArrayByteLength?.call(value);
      } catch {
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      if (
        typeof chunkLength !== "number" ||
        !Number.isSafeInteger(chunkLength) ||
        chunkLength < 0
      ) {
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      if (size + chunkLength > max) {
        cancelReader(reader);
        throw new DomainError("EXTERNAL_BODY_TOO_LARGE", 413);
      }
      let copy: Uint8Array;
      try {
        copy = new Uint8Array(chunkLength);
        copy.set(value);
      } catch {
        cancelReader(reader);
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      size += chunkLength;
      chunks.push(copy);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
}
