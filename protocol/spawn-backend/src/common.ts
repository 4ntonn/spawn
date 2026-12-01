import { sha256 } from "@noble/hashes/sha2.js";
/** Caller-facing error fields that may differ from internal retry semantics. */
export interface PublicErrorEnvelope {
  retryable?: boolean;
  details?: Record<string, unknown>;
}
export class DomainError extends Error {
  constructor(
    public code: string,
    public status = 400,
    public retryable = false,
    message = code,
    /** Serialized to callers only; `retryable` above keeps server workflows terminal. */
    public envelope?: PublicErrorEnvelope,
  ) {
    super(message);
  }
}
/** Additive fields for an error body. Absent for ordinary errors, so existing shapes stay exact. */
export function publicErrorFields(error: unknown): Record<string, unknown> {
  if (!(error instanceof DomainError) || !error.envelope) return {};
  return {
    message: error.message,
    retryable: error.envelope.retryable ?? error.retryable,
    ...(error.envelope.details ? { details: error.envelope.details } : {}),
  };
}
/** Rebuild a remote error (internal hop) without losing its public envelope. */
export function remoteDomainError(
  status: number,
  error: { code?: string; message?: string; retryable?: boolean; details?: unknown } | undefined,
  fallbackCode: string,
): DomainError {
  const details =
    error?.details && typeof error.details === "object" && !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : undefined;
  const code =
    typeof error?.code === "string" && error.code.trim().length > 0
      ? error.code
      : fallbackCode;
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : undefined;
  const retryable =
    typeof error?.retryable === "boolean" ? error.retryable : undefined;
  return new DomainError(
    code,
    status,
    details ? betaInternalRetryable(code, retryable) : (retryable ?? false),
    message,
    details ? { retryable, details } : undefined,
  );
}
function betaInternalRetryable(code: string, retryable: boolean | undefined) {
  // A shortfall is fixable by the user, never by an automatic server retry.
  return code === "BETA_TOKEN_REQUIRED" ? false : (retryable ?? false);
}
export function assert(
  condition: unknown,
  code: string,
  status = 400,
): asserts condition {
  if (!condition) throw new DomainError(code, status);
}
function isOmittedJsonValue(v: unknown): boolean {
  return v === undefined || typeof v === "function" || typeof v === "symbol";
}
function unwrapJsonValue(v: unknown, key: string): unknown {
  if (v !== null && typeof v === "object") {
    const toJSON = (v as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return (toJSON as (k: string) => unknown).call(v, key);
    }
  }
  return v;
}
function canonicalValue(v: unknown, seen: Set<object>): string {
  if (isOmittedJsonValue(v)) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "undefined";
  if (seen.has(v)) throw new TypeError("Converting circular structure to JSON");
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const len = v.length;
      const items: string[] = [];
      for (let i = 0; i < len; i++) {
        const item = unwrapJsonValue(v[i], String(i));
        items.push(isOmittedJsonValue(item) ? "null" : canonicalValue(item, seen));
      }
      return "[" + items.join(",") + "]";
    }
    const rec = v as Record<string, unknown>;
    const entries: string[] = [];
    for (const k of Object.keys(rec).sort()) {
      const val = unwrapJsonValue(rec[k], k);
      if (!isOmittedJsonValue(val)) {
        entries.push(JSON.stringify(k) + ":" + canonicalValue(val, seen));
      }
    }
    return "{" + entries.join(",") + "}";
  } finally {
    seen.delete(v);
  }
}
export function canonical(v: unknown): string {
  return canonicalValue(unwrapJsonValue(v, ""), new Set());
}
export function hash(v: unknown): string {
  return (
    "sha256:" +
    Array.from(
      sha256(
        new TextEncoder().encode(typeof v === "string" ? v : canonical(v)),
      ),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("")
  );
}
export function id(prefix: string): string {
  return prefix + "_" + crypto.randomUUID().replaceAll("-", "");
}
export function iso(now: number): string {
  return new Date(now).toISOString();
}
export interface SqlLike {
  exec<T = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): Iterable<T>;
}
export function rows<T>(
  sql: SqlLike,
  query: string,
  ...params: unknown[]
): T[] {
  return Array.from(sql.exec<T>(query, ...params));
}
export function bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}
export function noSecrets(s: string): boolean {
  return !/(?:\bBearer\s+[A-Za-z0-9._-]{12,}|\bsk-[A-Za-z0-9]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[_ -]?key|access[_ -]?token|password)\s*[:=]\s*\S{8,})/i.test(
    s,
  );
}
