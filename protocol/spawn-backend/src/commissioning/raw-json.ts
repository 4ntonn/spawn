import { bytes, DomainError } from "../common";

const MAX_BYTES = 131072;
const MAX_DEPTH = 64;

/** Validate raw JSON before JSON.parse can discard duplicate object members.
 * Callers that already bound a larger body (the publisher response reader)
 * pass their own cap; the commissioning default stays MAX_BYTES. */
export function parseCommissioningJson(
  source: string,
  maxBytes: number = MAX_BYTES,
): unknown {
  if (typeof source !== "string") throw new DomainError("INVALID_JSON", 400);
  if (bytes(source) > maxBytes) throw new DomainError("BODY_TOO_LARGE", 413);
  let offset = 0;
  const invalid = (): never => {
    throw new DomainError("INVALID_JSON", 400);
  };
  const whitespace = () => {
    while (/[\t\n\r ]/.test(source[offset] ?? "x")) offset++;
  };
  const string = (): string => {
    const start = offset++;
    while (offset < source.length) {
      const character = source[offset++];
      if (character === '"') {
        let decoded: string;
        try {
          decoded = JSON.parse(source.slice(start, offset)) as string;
        } catch {
          return invalid();
        }
        for (let index = 0; index < decoded.length; index++) {
          const code = decoded.charCodeAt(index);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = decoded.charCodeAt(++index);
            if (!(next >= 0xdc00 && next <= 0xdfff)) invalid();
          } else if (code >= 0xdc00 && code <= 0xdfff) invalid();
        }
        return decoded;
      }
      if (character.charCodeAt(0) < 0x20) invalid();
      if (character === "\\") {
        const escape = source[offset++];
        if (escape === "u") {
          if (!/^[a-fA-F0-9]{4}$/.test(source.slice(offset, offset + 4)))
            invalid();
          offset += 4;
        } else if (!escape || !'"\\/bfnrt'.includes(escape)) invalid();
      }
    }
    return invalid();
  };
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const value = (depth: number): void => {
    if (depth > MAX_DEPTH) invalid();
    whitespace();
    const character = source[offset];
    if (character === "{" || character === "[") {
      if (depth >= MAX_DEPTH) invalid();
      const object = character === "{";
      const close = object ? "}" : "]";
      const keys = new Set<string>();
      offset++;
      whitespace();
      if (source[offset] === close) {
        offset++;
        return;
      }
      for (;;) {
        whitespace();
        if (object) {
          if (source[offset] !== '"') invalid();
          const key = string();
          if (keys.has(key)) invalid();
          keys.add(key);
          whitespace();
          if (source[offset++] !== ":") invalid();
        }
        value(depth + 1);
        whitespace();
        const next = source[offset++];
        if (next === close) return;
        if (next !== ",") invalid();
      }
    }
    if (character === '"') {
      string();
      return;
    }
    for (const literal of ["true", "false", "null"]) {
      if (source.startsWith(literal, offset)) {
        offset += literal.length;
        return;
      }
    }
    number.lastIndex = offset;
    const match = number.exec(source);
    if (!match || !Number.isFinite(Number(match[0]))) invalid();
    offset = number.lastIndex;
  };
  value(0);
  whitespace();
  if (offset !== source.length) invalid();
  try {
    return JSON.parse(source);
  } catch {
    return invalid();
  }
}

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
  if (mediaType?.trim().toLowerCase() !== "application/json") return false;
  const seenParams = new Set<string>();
  for (const param of params) {
    const trimmed = param.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return false;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const rawValue = trimmed.slice(eq + 1).trim();
    if (!PARAM_TOKEN.test(key) || seenParams.has(key)) return false;
    seenParams.add(key);
    if (!PARAM_TOKEN.test(rawValue) && !PARAM_QUOTED.test(rawValue))
      return false;
    if (key !== "charset") continue;
    let value = trimmed.slice(eq + 1).trim();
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
