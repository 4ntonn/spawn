// Both signature algorithms authenticate these exact bytes. Rings owns the
// canonical inner payload and its existing selection-signature domain.
export const DUAL_RELEASE_PROFILE = 'spawn.knowledge-release.ed25519-ml-dsa-65.v1' as const;

export type ReleaseKeyBinding = Readonly<{
  issuerId: string;
  installationId: string | null;
  keyEpoch: number;
  ed25519KeyId: string;
  mlDsa65KeyId: string;
}>;

export type DualReleaseEvidence = Readonly<{
  profile: typeof DUAL_RELEASE_PROFILE;
  binding: ReleaseKeyBinding;
  ed25519: Uint8Array;
  mlDsa65: Uint8Array;
}>;

export type TrustedReleaseKeys = Readonly<{
  binding: ReleaseKeyBinding;
  ed25519PublicKey: Uint8Array;
  mlDsa65PublicKey: Uint8Array;
}>;

const encoder = new TextEncoder();
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isId = (s: unknown): s is string => typeof s === 'string' && opaqueId.test(s);
const BINDING_FIELDS = ['issuerId', 'installationId', 'keyEpoch', 'ed25519KeyId', 'mlDsa65KeyId'] as const;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const taTag = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const taBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const taByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get!;
const taByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;

export function copyUint8Array(value: unknown, exactLength?: number): Uint8Array<ArrayBuffer> | null {
  try {
    if (taTag.call(value) !== 'Uint8Array') return null;
    const byteLength = taByteLength.call(value) as number;
    if (!Number.isSafeInteger(byteLength)) return null;
    if (exactLength !== undefined ? byteLength !== exactLength : byteLength <= 0) return null;
    const buffer = taBuffer.call(value) as ArrayBufferLike;
    const byteOffset = taByteOffset.call(value) as number;
    const out = new Uint8Array(byteLength);
    out.set(new Uint8Array(buffer, byteOffset, byteLength));
    return out;
  } catch {
    return null;
  }
}

export function readOwnEnumerableData(input: unknown, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false };
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field?.enumerable || !('value' in field)) return { ok: false };
    return { ok: true, value: field.value };
  } catch {
    return { ok: false };
  }
}

export function snapshotDataFields<K extends string>(input: unknown, fields: readonly K[]): Record<K, unknown> | null {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Reflect.ownKeys(input).length !== fields.length) {
      return null;
    }
    const values = Object.create(null) as Record<K, unknown>;
    for (const k of fields) {
      const field = Object.getOwnPropertyDescriptor(input, k);
      if (!field?.enumerable || !('value' in field)) return null;
      values[k] = field.value;
    }
    return values;
  } catch {
    return null;
  }
}

export function hasOnlyDataFields(input: unknown, fields: readonly string[]): input is Record<string, unknown> {
  return snapshotDataFields(input, fields) !== null;
}

export function snapshotReleaseKeyBinding(input: unknown): ReleaseKeyBinding | null {
  const values = snapshotDataFields(input, BINDING_FIELDS);
  if (!values) return null;
  const issuerId = values.issuerId;
  const installationId = values.installationId;
  const keyEpoch = values.keyEpoch;
  const ed25519KeyId = values.ed25519KeyId;
  const mlDsa65KeyId = values.mlDsa65KeyId;
  if (!isId(issuerId) || (installationId !== null && !isId(installationId)) ||
      typeof keyEpoch !== 'number' || !Number.isSafeInteger(keyEpoch) || keyEpoch < 1 ||
      !isId(ed25519KeyId) || !isId(mlDsa65KeyId) || ed25519KeyId === mlDsa65KeyId) {
    return null;
  }
  return { issuerId, installationId, keyEpoch, ed25519KeyId, mlDsa65KeyId };
}

export function isReleaseKeyBinding(input: unknown): input is ReleaseKeyBinding {
  return snapshotReleaseKeyBinding(input) !== null;
}

/** Receives the result of the pinned Rings codec's knowledgeReleaseSigningBytes.
 * The restricted ASCII identifiers make the JSON representation unambiguous.
 * The zero byte terminates the header; the remaining payload is verbatim. */
export function dualReleaseSigningBytes(payload: Uint8Array, binding: ReleaseKeyBinding): Uint8Array<ArrayBuffer> {
  const bytes = copyUint8Array(payload);
  const snapshot = snapshotReleaseKeyBinding(binding);
  if (!bytes || !snapshot) {
    throw new TypeError('INVALID_RELEASE_SIGNING_INPUT');
  }
  const header = encoder.encode(JSON.stringify([
    DUAL_RELEASE_PROFILE, snapshot.issuerId, snapshot.installationId, snapshot.keyEpoch,
    snapshot.ed25519KeyId, snapshot.mlDsa65KeyId,
  ]));
  const message = new Uint8Array(header.length + 1 + bytes.byteLength);
  message.set(header);
  message.set(bytes, header.length + 1);
  return message;
}
