import { assert, DomainError } from "../common";

/** RFC 9110 section 8.3.1: the type and subtype are case-insensitive, and
 * optional whitespace may surround the ";" that introduces a parameter. */
export function isJsonMediaType(header: string | null): boolean {
  return header?.split(";")[0].trim().toLowerCase() === "application/json";
}
export async function boundedBytes(
  request: Pick<Request, "headers" | "body">,
  max: number,
): Promise<Uint8Array<ArrayBuffer>> {
  assert(
    !request.headers.get("content-encoding"),
    "ENCODED_BODY_REJECTED",
    415,
  );
  const reader = request.body?.getReader();
  assert(reader, "BODY_REQUIRED", 422);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > max) {
        await reader.cancel();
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
