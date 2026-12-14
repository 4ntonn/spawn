import { DomainError, id, bytes, publicErrorFields } from "./common";
export function success(
  data: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return Response.json(
    { data, request_id: id("request") },
    { status, headers: { "cache-control": "no-store", ...headers } },
  );
}
export function failure(e: unknown): Response {
  const d =
    e instanceof DomainError ? e : new DomainError("INTERNAL_ERROR", 500, true);
  return Response.json(
    {
      error: { code: d.code, message: d.message, retryable: d.retryable, ...publicErrorFields(d) },
      request_id: id("request"),
    },
    { status: d.status, headers: { "cache-control": "no-store" } },
  );
}
export async function jsonBody(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new DomainError("JSON_REQUIRED", 415);
  const b = await request.text();
  if (bytes(b) > 131072) throw new DomainError("BODY_TOO_LARGE", 413);
  try {
    return JSON.parse(b);
  } catch {
    throw new DomainError("INVALID_JSON", 400);
  }
}
