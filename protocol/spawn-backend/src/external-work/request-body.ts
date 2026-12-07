import { assert, DomainError } from "../common";

function splitMediaTypeParams(header: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < header.length; index++) {
    const character = header[index]!;
    if (inQuotes && character === "\\" && index + 1 < header.length) {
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
  parts.push(current);
  return parts;
}

/** RFC 9110 section 8.3.1: the type and subtype are case-insensitive, and
 * optional whitespace may surround the ";" that introduces a parameter.
 * Callers decode strictly as UTF-8, so reject non-UTF-8 or malformed charset params. */
export function isJsonMediaType(header: string | null): boolean {
  if (typeof header !== "string" || !header) return false;
  const [mediaType, ...params] = splitMediaTypeParams(header);
  if (mediaType?.trim().toLowerCase() !== "application/json") return false;
  for (const param of params) {
    const trimmed = param.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      if (trimmed.toLowerCase() === "charset") return false;
      continue;
    }
    const key = trimmed.slice(0, eq).trim().toLowerCase();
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
      const item = await reader.read();
      if (item.done) break;
      if (!(item.value instanceof Uint8Array)) {
        await reader.cancel().catch(() => {});
        throw new DomainError("INVALID_EXTERNAL_BODY", 422);
      }
      size += item.value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        throw new DomainError("EXTERNAL_BODY_TOO_LARGE", 413);
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return all;
}
