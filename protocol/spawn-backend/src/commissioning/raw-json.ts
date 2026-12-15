import { DomainError, parseCommissioningJson } from "../common";

export { parseCommissioningJson };

const MAX_BYTES = 131072;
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

// RFC 9110 section 5.6.3: OWS is SP / HTAB only. String.trim() also strips
// VT, FF, NBSP and other Unicode whitespace, so a Content-Type padded with
// those bytes (all legal ByteString header values) was accepted here while
// a conforming parser in the path reads a different, malformed media type
// or parameter name -- the ambiguity the checks below fail closed on.
function trimOws(value: string): string {
  return value.replace(/^[ 	]+|[ 	]+$/g, "");
}

// RFC 9110 section 5.6.2: a parameter is name "=" (token / quoted-string),
// and parameter names are case-insensitive. A malformed or repeated
// parameter is ambiguous — another parser in the path may read a different
// charset than this one — so it fails closed instead of being silently
// skipped. This is the commissioning copy of the external-work media-type
// check (isJsonMediaType in external-work/request-body.ts); keep the two
// in step, as with the Content-Encoding refusal below.
const PARAM_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PARAM_QUOTED = /^"(?:[\t !#-\[\]-~\u0080-\u00ff]|\\[\t !-~\u0080-\u00ff])*"$/;

function isUtf8JsonContentType(header: string | null): boolean {
  if (!header) return false;
  const split = splitMediaTypeParams(header);
  if (!split) return false;
  const [mediaType, ...params] = split;
  if (trimOws(mediaType ?? "").toLowerCase() !== "application/json") return false;
  const seenParams = new Set<string>();
  for (const param of params) {
    const trimmed = trimOws(param);
    // RFC 9110 section 5.6.6 allows empty parameter positions
    // (*( OWS ";" OWS [ parameter ] )); skip the slot, but every
    // nonempty parameter is still validated in full below.
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return false;
    const key = trimOws(trimmed.slice(0, eq)).toLowerCase();
    const rawValue = trimOws(trimmed.slice(eq + 1));
    if (!PARAM_TOKEN.test(key) || seenParams.has(key)) return false;
    seenParams.add(key);
    if (!PARAM_TOKEN.test(rawValue) && !PARAM_QUOTED.test(rawValue))
      return false;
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

/** Count streamed bytes before decoding; Content-Length is never the limit. */
export async function commissioningJsonBody(
  request: Request,
): Promise<unknown> {
  if (!isUtf8JsonContentType(request.headers.get("content-type")))
    throw new DomainError("JSON_REQUIRED", 415);
  // The body is decoded as plain UTF-8 JSON, never decompressed, so a
  // Content-Encoding label must refuse rather than be silently ignored
  // (the same refusal boundedBytes makes for external-work bodies):
  // otherwise a plain body labelled gzip is accepted as if unencoded,
  // and a genuinely encoded one fails later as malformed JSON.
  if (request.headers.get("content-encoding"))
    throw new DomainError("ENCODED_BODY_REJECTED", 415);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.body?.getReader();
  } catch {
    throw new DomainError("INVALID_JSON", 400);
  }
  if (!reader) throw new DomainError("INVALID_JSON", 400);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let total = 0;
  let source = "";
  try {
    for (;;) {
      const item = await reader.read();
      if (!item || typeof item !== "object") {
        throw new DomainError("INVALID_JSON", 400);
      }
      if (item.done) break;
      const value = item.value;
      if (!isUint8Array(value)) {
        throw new DomainError("INVALID_JSON", 400);
      }
      const chunkLength = typedArrayByteLength?.call(value);
      // The cap bounds bytes, not chunk count: an empty chunk never
      // advances total, so a stream yielding only empty chunks would be
      // read forever without reaching the cap or the end of the body.
      if (
        typeof chunkLength !== "number" ||
        !Number.isSafeInteger(chunkLength) ||
        chunkLength <= 0
      ) {
        throw new DomainError("INVALID_JSON", 400);
      }
      total += chunkLength;
      if (total > MAX_BYTES) {
        throw new DomainError("BODY_TOO_LARGE", 413);
      }
      const copy = new Uint8Array(chunkLength);
      copy.set(value);
      source += decoder.decode(copy, { stream: true });
    }
    source += decoder.decode();
  } catch (error) {
    try {
      void Promise.resolve(reader.cancel()).catch(() => {});
    } catch {}
    if (error instanceof DomainError) throw error;
    throw new DomainError("INVALID_JSON", 400);
  } finally {
    reader.releaseLock();
  }
  return parseCommissioningJson(source);
}
