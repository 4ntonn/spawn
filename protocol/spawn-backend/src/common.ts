import { sha256 } from "@noble/hashes/sha2.js";
/** Caller-facing error fields that may differ from internal retry semantics. */
export interface PublicErrorEnvelope {
  retryable?: boolean;
  details?: Record<string, unknown>;
}
// Fields are assigned in the body, not as constructor parameter properties, so Node can
// load this file by type stripping alone (Node 26 removed --experimental-transform-types).
export class DomainError extends Error {
  code: string;
  status: number;
  retryable: boolean;
  /** Serialized to callers only; `retryable` above keeps server workflows terminal. */
  envelope?: PublicErrorEnvelope;
  constructor(
    code: string,
    status = 400,
    retryable = false,
    message = code,
    envelope?: PublicErrorEnvelope,
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.envelope = envelope;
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
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
// Same blank-rendering set the publisher client falls back on: trim()
// alone lets a code or message of only zero-width, Braille-blank, control
// or format characters through as an invisible value, and an invisible
// suffix on a real code ("BETA_TOKEN_REQUIRED\u200b") renders identically
// while evading the exact-code rule below. A code is an identifier, so
// those characters are stripped from it; a message keeps its visible
// script shaping and is only refused when nothing visible remains.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115f\u1160\u3164\uffa0\p{White_Space}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Noncharacter_Code_Point}\uFFFC\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
export const hasVisibleText = (value: string) =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;
/** Required labels need a base beyond nonspacing/enclosing marks; Mc stays. */
export const hasVisibleLabel = (value: string) =>
  hasVisibleText(value.replace(/[\p{Mn}\p{Me}]/gu, ""));
// White_Space stays out of the code strip: an internal space is a visible
// separator, not an invisible disguise, and trim() already handles padding.
const INVISIBLE_IN_CODE =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115f\u1160\u3164\uffa0\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Noncharacter_Code_Point}\uFFFC\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;

/** Rebuild a remote error (internal hop) without losing its public envelope. */
export function remoteDomainError(
  status: number,
  error: { code?: string; message?: string; retryable?: boolean; details?: unknown } | undefined,
  fallbackCode: string,
): DomainError {
  const details = isPlainObject(error?.details) ? error.details : undefined;
  const trimmedCode =
    typeof error?.code === "string"
      ? error.code.replace(INVISIBLE_IN_CODE, "").trim()
      : "";
  const code = hasVisibleLabel(trimmedCode) ? trimmedCode : fallbackCode;
  const message =
    typeof error?.message === "string" && hasVisibleLabel(error.message)
      ? error.message
      : undefined;
  const retryable =
    typeof error?.retryable === "boolean" ? error.retryable : undefined;
  const internalRetryable = betaInternalRetryable(code, retryable);
  return new DomainError(
    code,
    status,
    internalRetryable,
    message,
    // Keep the public envelope when the caller-facing retryable flag
    // differs from the internal one, even without details to carry it. An
    // error that sent no flag has nothing public to keep.
    details || (retryable !== undefined && retryable !== internalRetryable)
      ? { retryable, ...(details ? { details } : {}) }
      : undefined,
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
// Depth and node count alone do not bound expansion: a shared-object DAG
// (the same child referenced from both keys, ~21 levels deep) or an array
// repeating one long string expands to tens of millions of output
// characters from a tiny in-memory graph, and hash() then encodes the
// whole expansion. Charge every visited node plus every string/key
// character against one budget well above the largest legitimate input
// (a research record is capped at 1 MiB, a content graph at 256 KiB) and
// fail closed before materializing the expansion. The depth cap keeps a
// deeply nested value from overflowing the stack first.
const bigintValueOf = BigInt.prototype.valueOf;
const CANONICAL_BUDGET = 2_097_152;
const CANONICAL_MAX_DEPTH = 512;
interface CanonicalBudget {
  remaining: number;
}
function chargeCanonical(budget: CanonicalBudget, units: number): void {
  budget.remaining -= units;
  if (budget.remaining < 0) {
    throw new TypeError("Converting too large a structure to canonical JSON");
  }
}
function canonicalValue(
  raw: unknown,
  key: string,
  seen: Set<object>,
  budget: CanonicalBudget,
  depth: number,
): string | undefined {
  if (depth > CANONICAL_MAX_DEPTH) {
    throw new TypeError("Converting too deeply nested a structure to canonical JSON");
  }
  chargeCanonical(budget, 1);
  const isWrapperObj = raw !== null && typeof raw === "object";
  if (isWrapperObj && seen.has(raw)) {
    throw new TypeError("Converting circular structure to JSON");
  }
  const v = unwrapJsonValue(raw, key);
  if (isOmittedJsonValue(v)) return undefined;
  // Charge the unwrapped value, not the raw one: a toJSON returning a long
  // string expands exactly like a stored string, so charging only raw
  // strings let the same payload through wrapped. Charge the encoded form,
  // not the raw length: a control character encodes as six characters
  // (\u0000), so charging raw length let an escaped payload materialize
  // roughly six times the budget.
  if (typeof v === "string") {
    const encoded = JSON.stringify(v);
    chargeCanonical(budget, encoded.length);
    return encoded;
  }
  if (v === null || typeof v !== "object") {
    // Charge the encoded form like strings and keys: a number leaf is
    // charged one unit per visit but encodes to up to 23 characters, so
    // an array DAG of maximum-length numbers (20 shared arrays, about
    // 2.1M visits) materialized roughly 27M characters under the
    // 2,097,152 budget. Booleans and null encode to 4-5 characters.
    // JSON.stringify still throws for a BigInt before any charge.
    const encoded = JSON.stringify(v);
    chargeCanonical(budget, encoded.length);
    return encoded;
  }
  let boxedBigInt = false;
  try {
    bigintValueOf.call(v);
    boxedBigInt = true;
  } catch { /* Ordinary objects have no BigInt internal slot. */ }
  if (boxedBigInt) throw new TypeError("Do not know how to serialize a BigInt");
  if (v instanceof Number || v instanceof Boolean || v instanceof String) {
    // A boxed primitive serializes to its full contents; charge them too.
    const encoded = JSON.stringify(v.valueOf());
    chargeCanonical(budget, encoded.length);
    return encoded;
  }
  if (isWrapperObj) seen.add(raw);
  try {
    if (v !== raw) {
      if (seen.has(v)) throw new TypeError("Converting circular structure to JSON");
      seen.add(v);
    }
    try {
      if (Array.isArray(v)) {
        const len = v.length;
        const items: string[] = [];
        for (let i = 0; i < len; i++) {
          const encoded = canonicalValue(v[i], String(i), seen, budget, depth + 1);
          items.push(encoded === undefined ? "null" : encoded);
        }
        return "[" + items.join(",") + "]";
      }
      const rec = v as Record<string, unknown>;
      const entries: string[] = [];
      for (const k of Object.keys(rec).sort()) {
        // Keys encode with the same escaping as string values, plus the colon.
        chargeCanonical(budget, JSON.stringify(k).length + 1);
        const encoded = canonicalValue(rec[k], k, seen, budget, depth + 1);
        if (encoded !== undefined) {
          entries.push(JSON.stringify(k) + ":" + encoded);
        }
      }
      return "{" + entries.join(",") + "}";
    } finally {
      if (v !== raw) seen.delete(v);
    }
  } finally {
    if (isWrapperObj) seen.delete(raw);
  }
}
export function canonical(v: unknown): string {
  return (
    canonicalValue(v, "", new Set(), { remaining: CANONICAL_BUDGET }, 0) ??
    "undefined"
  );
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
// Raw authority parsing keeps embedded/encoded @ inside the whole password.
// A placeholder exemption applies only to the complete decoded password.
function hasCredentialUserinfo(value: string): boolean {
  for (const match of value.matchAll(/(?:\b[a-z][a-z0-9+.-]*:)?\/\/([^\s/?#]+)/gi)) {
    const authority = match[1]!;
    const at = authority.lastIndexOf("@");
    if (at < 0) continue;
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(":");
    if (colon < 0) continue;
    const rawPassword = userinfo.slice(colon + 1);
    let password = rawPassword;
    try { password = decodeURIComponent(password); } catch { /* Keep malformed escapes literal. */ }
    if (rawPassword.length >= 8 && !/^(?:redacted|placeholder|changeme|example)$/i.test(password)) return true;
  }
  return false;
}

const PROVIDER_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/i,
  /\bwhsec_[A-Za-z0-9]{16,}/,
  /\bhooks\.slack(?:-gov)?\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}\b/i,
  /\b(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[0-9]{17,20}\/[A-Za-z0-9_-]{50,}\b/i,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43,}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  /\bhf_[A-Za-z0-9]{34,}/,
  /\bgsk_[A-Za-z0-9]{52,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bshpat_[0-9a-fA-F]{32,}/,
  /\bpypi-[A-Za-z0-9_-]{50,}/,
  /\bdo[opr]_v1_[0-9a-f]{64,}/,
  /\bdckr_(?:pat|oat)_[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/,
  /\blin_api_[A-Za-z0-9]{20,}/,
  /\bpat[A-Za-z0-9]{14}\.[0-9a-f]{64}/,
  /\bpscale_(?:tkn|oauth|pw)_[A-Za-z0-9][A-Za-z0-9_=-]{31,}/,
  /\bPMAK-[0-9a-fA-F]{24}-[0-9a-fA-F]{34}\b/,
  /\bsbp_[a-z0-9_-]{40}\b/,
  /\bglsa_[A-Za-z0-9]{32}_[0-9a-fA-F]{8}\b/,
  /\brzp_(?:live|test)_[A-Za-z0-9]{14}\b/,
  /\bsntry[su]_[A-Za-z0-9_=-]{40,}/,
  /\bsq0(?:atp|csp)-[A-Za-z0-9_-]{22,}/,
  /\bdp\.(?:pt|st(?:\.[a-z0-9_-]{2,35})?|ct|scim|audit|sa|sc)\.[A-Za-z0-9]{40,44}\b/,
  /\br8_[A-Za-z0-9_-]{37}(?![A-Za-z0-9_-])/,
  /\bpplx-[A-Za-z0-9]{48}\b/,
  /\bre_[A-Za-z0-9]{32}\b/,
  /\bhv[sbr]\.[A-Za-z0-9_-]{24,}/,
  /\bxai-[A-Za-z0-9]{48,}\b/,
  /\bHRKU-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/,
  /\bpul-[0-9a-f]{40}(?![0-9a-f])/,
  /\bCCIP(?:AT|RJ)_[A-Za-z0-9]{22}_[0-9a-f]{40}(?![0-9a-f])/i,
  /\bcsk-[A-Za-z0-9]{40,}\b/,
  /\bpcsk_[A-Za-z0-9_-]{40,}\b/,
  /\bops_eyJ(?=[A-Za-z0-9_+\/.=-]{100,})[A-Za-z0-9_+\/=-]+(?:\.[A-Za-z0-9_+\/=-]+)*/,
  /\bfigd_[A-Za-z0-9_-]{40,}\b/,
  /\bntn_[A-Za-z0-9]{40,}\b/,
  /\blsv2_(?:pt|sk)_[A-Za-z0-9_]{32,}\b/,
  /(?<![A-Za-z0-9])rnd_[A-Za-z0-9]{20,}/,
  /(?<![A-Za-z0-9])tvly-[A-Za-z0-9][A-Za-z0-9_-]{19,}/,
  /(?<![A-Za-z0-9])NRAK-[A-Za-z0-9]{27,}/,
  /\bnfp_[A-Za-z0-9]{32,}\b/,
  /\bgb_pat_[A-Za-z0-9]{20,}/,
  /\bduffel_(?:live|test)_[A-Za-z0-9_-]{20,}/,
  /\bshippo_(?:live|test)_[A-Za-z0-9_-]{20,}/,
  /\bpersona_(?:sandbox|production)_[A-Za-z0-9_-]{20,}/,
  /\bcreem_(?:test_|live_)?[A-Za-z0-9]{20,}/,
  /\bloops_ak_[A-Za-z0-9]{48}_[A-Za-z0-9]{6}\b/,
  /\bory_(?:pat|apikey|wak)_[A-Za-z0-9_-]{20,}/,
  /\bunkey_[A-Za-z0-9_-]{20,}/,
  /\bnyk_v[01]_[A-Za-z0-9_-]{20,}/,
  /\bAPP_USR-\d{9,}-\d{6}-[A-Za-z0-9]{16,}-\d+\b/,
  /\bIST\.eyJ[A-Za-z0-9_-]{20,}/,
  /\bmlsn\.[A-Za-z0-9_-]{20,}/,
];

export function noSecrets(s: string): boolean {
  if (typeof s !== "string") return false;
// The credential shapes below mirror the SECRET list the mods and
  // backrooms checkers already refuse, so an unlabeled Stripe, GitHub or
  // AWS credential cannot pass here just because no "api_key=" label or
  // Bearer prefix precedes it. The labeled alternative also covers the other
  // canonical config labels (client_secret, auth/refresh token, private_key,
  // a bare secret, passwd, and the AWS config labels secret_access_key /
  // session_token): a generic value under those labels has no recognizable
  // shape either. The label may be quoted (pasted JSON/YAML) and `secret` may
  // carry a word prefix (webhook_secret, app_secret) or a _key suffix, since
  // \b cannot match after an underscore. A value that is exactly a redacted /
  // placeholder marker still passes, as the quoted and *_secret forms did
  // before they were covered. A quoted value is measured whole, spaces
  // included, up to its closing quote — or to the end of the string when
  // the quote is unterminated (a truncated paste), so a multi-word
  // passphrase under a secret label is refused once it reaches the
  // 8-character threshold either way. An escaped quote inside the value
  // (\" or \') is one escaped character, not the end of the value, so a
  // value split by an escaped quote is still measured whole. AWS key ids are upper-case, so that shape is
  // matched case-sensitively, as in those checkers: under the i flag any
  // 20-letter word starting "asia" (asianamericanstudies.cornell.edu) matched.
  return (
    !/(?:\bAuthorization["']?\s*:\s*["']?Basic\s+(?!(?:redacted|placeholder|changeme|example)(?:\s|$|[,}\]"']))[A-Za-z0-9+/=_-]{8,}|\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*|\bsk-[A-Za-z0-9_-]{12,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[_ -]?key|access[_ -]?token|auth[_ -]?token|refresh[_ -]?token|(?:[A-Za-z0-9]+[_-])?session[_ -]?token|client[_ -]?secret|private[_ -]?key|(?:[A-Za-z0-9]+[_-])?secret[_ -]?access[_ -]?key|(?:[A-Za-z0-9]+[_-])?secret(?:[_ -]?key)?|password|passwd)["']?\s*[:=]\s*(?:["](?!(?:redacted|placeholder|changeme|example)(?:["](?:\s|$|[,}\]])|$))(?:[^"\\]|\\.){8,}["]?|['](?!(?:redacted|placeholder|changeme|example)(?:['](?:\s|$|[,}\]])|$))(?:[^'\\]|\\.){8,}[']?|(?!(?:\[?redacted\]?|<redacted>|placeholder|changeme|example)(?:\s|$|[,}\]]))[^\s"']\S{7,}))/i.test(
      s,
    ) &&
    !/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/.test(s) &&
    // A bare JWT is the same session credential the Bearer clause above
    // refuses, minus the label: pasted on its own into a plan, prompt or
    // conversation it would otherwise be stored and forwarded verbatim.
    // The header segment of a JSON JOSE header always opens "eyJ" ({"), so
    // three long base64url segments are a credential shape, not prose;
    // short or two-segment dotted strings still pass. A five-segment JWE
    // matches on its first three segments and is refused too.
    !/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}={0,2}(?![A-Za-z0-9_-])/.test(
      s,
    ) &&
    // A connection string carries its credential as URL userinfo, with no
    // secret label or token shape for the clauses above to catch; refuse a
    // password of 8+ chars there too, while exact placeholders, passwordless
    // userinfo and host:port still pass. URL parsers treat the last @ as the userinfo delimiter, so allow @ inside the password (and protocol-relative //user:pass@host), still excluding / and ? so query shapes like ?next=/a:b@c pass.
    !hasCredentialUserinfo(s) &&
    // A Slack token pasted on its own has no secret label either: its
    // documented prefixes (xoxb/xoxp/xoxa/xoxr/xoxs/xoxc, xapp app-level,
    // xwfp workflow, and the xoxe/xoxe.xoxb rotating forms) name the
    // credential class, so a long hyphenated value under one is refused
    // like the shapes above; short suffixes and prose still pass.
    !/\b(?:xox[baprcs]|xapp|xwfp|xoxe(?:\.xox[bap])?)-[A-Za-z0-9](?:[A-Za-z0-9-]{8,}[A-Za-z0-9])/.test(s) &&
    // A Google API key pasted on its own has no secret label either: the
    // documented shape is the case-sensitive AIza prefix plus 35
    // URL-safe characters (39 total), the same fixed-shape refusal the
    // AWS key-id clause above applies. A labeled api_key= value is
    // already refused by the label clause; the bare key was not.
    !/\bAIza[0-9A-Za-z_-]{35}/.test(s) &&
    PROVIDER_SECRET_PATTERNS.every((pattern) => !pattern.test(s))
  );
}

// The duplicate-key JSON guard lives in common, not commissioning/raw-json:
// bull-hire (in the bull-local-qualification workflow path list, like this
// file) reads provider quotes through it, and importing commissioning/
// raw-json from bull-hire would put a module outside that list into the
// replay closure. commissioning/raw-json re-exports it for its callers.
const MAX_JSON_BYTES = 131072;
const MAX_DEPTH = 64;

/** Validate raw JSON before JSON.parse can discard duplicate object members. */
export function parseCommissioningJson(
  source: string,
  maxBytes: number = MAX_JSON_BYTES,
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
