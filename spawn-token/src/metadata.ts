import type { PublicMetadata } from './types.js';
export class LaunchError extends Error { constructor(public readonly code: string) { super(code); this.name = 'LaunchError'; } }
export function requireCondition(condition: unknown, code: string): asserts condition { if (!condition) throw new LaunchError(code); }
export function cloneStructured<T>(value: T, code: string): T {
  try { return structuredClone(value); } catch { throw new LaunchError(code); }
}
// TextEncoder, and so the on-chain borsh string, writes a lone surrogate as U+FFFD.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export function validateText(value: unknown, maxBytes: number, code: string, { zeroWidth = 'refuse' }: { zeroWidth?: 'refuse' | 'visible' | 'stored' } = {}): asserts value is string {
  // Zero-width format characters are invisible, and trim() does not remove
  // U+200B, so a name of only U+200B passes the non-empty check above yet
  // displays blank; U+2060 and U+FEFF likewise let distinct names render as
  // the same name. Same gap mods/check.mjs fixed for mod names (#1046).
  // (U+200C/U+200D stay allowed: real scripts and emoji sequences need them.)
  // Free text (a proposal reason) is not a name: Thai, Khmer or Japanese
  // prose carries U+200B word breaks. 'visible' allows them in new free text
  // as long as visible text remains, like a mod description (mods/check.mjs).
  // 'stored' re-reads text written before this rule existed (#1048): it
  // applies the old rule unchanged, so an entry the old writer stored, even
  // one of only U+200B, never makes its whole ledger unreadable. The same
  // holds for the lone-surrogate rule (#614): the writer stored such text
  // before it, for example a reason cut in the middle of an emoji.
  const zeroWidthOk = typeof value === 'string' && (
    zeroWidth === 'stored' ? true
      : zeroWidth === 'visible' ? value.replace(/[\u200b\u2060\ufeff]/gu, '').trim().length > 0
      : !/[\u200b\u2060\ufeff]/u.test(value));
  requireCondition(typeof value === 'string' && value.length > 0 && value === value.trim() && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) && zeroWidthOk && (zeroWidth === 'stored' || !LONE_SURROGATE.test(value)) && new TextEncoder().encode(value).length <= maxBytes, code);
}
/** Syntactic public URL gate. Storage must separately verify public DNS, content type, immutability and fetchability. */
export function validatePublicHttps(value: unknown, maxBytes = 2048): asserts value is string {
  validateText(value, maxBytes, 'INVALID_URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new LaunchError('INVALID_URL'); }
  const authority = value.replace(/[\t\n\r]/g, '').replace(/^[^:]*:[/\\]*/, '').split(/[/?#\\]/, 1)[0]!;
  // A trailing dot is the same DNS name (WHATWG keeps it on domain names but
  // strips it on IPv4), so normalize it away before the public-host checks;
  // otherwise `https://localhost./x` slips past the reserved-name list.
  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  requireCondition(url.protocol === 'https:' && /^https:\/\/[^/\\]/i.test(value) && !value.includes('\\') && !url.username && !url.password && !authority.includes('@')
    && !url.hash && !url.search && !value.includes('?') && !value.includes('#')
    // WHATWG parsing percent-encodes space/<> and non-ASCII, and keeps malformed percent escapes,
    // so the stored string would not be the checked URL. Require the raw form well-formed.
    && !/[^\u0000-\u007F]/.test(value) && !/[\s<>"`{}|^[\]]/.test(value) && !/%(?![0-9A-Fa-f]{2})/.test(value)
    && !host.includes(':') && host.length <= 253 && host.includes('.')
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && !/^(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+)){0,3}$/.test(host)
    // Same private-network suffixes the clipper import policy refuses (_BLOCKED_SUFFIXES), plus the RFC 6761 test names.
    && !['localhost','local','internal','lan','home','corp','intranet','arpa','test','invalid'].some(s => host === s || host.endsWith(`.${s}`))
    && (!url.port || url.port === '443'), 'INVALID_PUBLIC_URL');
}
export function validatePublicMetadata(value: unknown): PublicMetadata {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_METADATA');
  const proto = Object.getPrototypeOf(value);
  requireCondition(proto === Object.prototype || proto === null, 'INVALID_METADATA');
  const fields = new Set(['name','symbol','description','image','showName','createdOn','website']);
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    requireCondition(typeof key === 'string' && fields.has(key), 'PRIVATE_OR_UNKNOWN_METADATA_FIELD');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'INVALID_METADATA');
    snapshot[key] = descriptor.value;
  }
  const { name, symbol, description, image, showName, createdOn, website } = snapshot;
  validateText(name,32,'INVALID_NAME'); validateText(symbol,13,'INVALID_SYMBOL');
  requireCondition(typeof description === 'string' && !LONE_SURROGATE.test(description) && new TextEncoder().encode(description).length <= 2048 && !/\u0000/.test(description), 'INVALID_DESCRIPTION');
  validatePublicHttps(image); validatePublicHttps(createdOn);
  if (website !== undefined) validatePublicHttps(website);
  requireCondition(typeof showName === 'boolean', 'INVALID_METADATA');
  const normalized: Record<string, unknown> = {
    name, symbol, description,
    image, showName, createdOn,
    ...(website !== undefined ? { website } : {}),
  };
  return Object.freeze(normalized) as unknown as PublicMetadata;
}
function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    requireCondition(Number.isSafeInteger(value) && !Object.is(value, -0), 'NON_CANONICAL_NUMBER');
    return JSON.stringify(value);
  }
  requireCondition(typeof value === 'object' && !seen.has(value), 'NON_CANONICAL_VALUE');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      requireCondition(Reflect.ownKeys(value).length === value.length + 1, 'NON_CANONICAL_VALUE');
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'NON_CANONICAL_VALUE');
        items.push(serializeCanonical(descriptor.value, seen));
      }
      return `[${items.join(',')}]`;
    }
    requireCondition(Object.getPrototypeOf(value) === Object.prototype, 'NON_CANONICAL_VALUE');
    const ownKeys = Reflect.ownKeys(value);
    const keys: string[] = [];
    for (const key of ownKeys) {
      requireCondition(typeof key === 'string', 'NON_CANONICAL_VALUE');
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'NON_CANONICAL_VALUE');
      keys.push(key);
    }
    keys.sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${serializeCanonical(Object.getOwnPropertyDescriptor(value, key)!.value, seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}
const typedArrayToStringTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get;

function isUint8Array(value: unknown): value is Uint8Array {
  return typedArrayToStringTag?.call(value) === 'Uint8Array';
}

export async function sha256(value: string | Uint8Array): Promise<string> {
  let bytes: Uint8Array<ArrayBuffer>;
  if (typeof value === 'string') {
    bytes = new TextEncoder().encode(value);
  } else {
    requireCondition(isUint8Array(value), 'INVALID_HASH_INPUT');
    try {
      bytes = Uint8Array.from(value);
    } catch {
      throw new LaunchError('INVALID_HASH_INPUT');
    }
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256',bytes);
  return `sha256:${Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('')}`;
}
