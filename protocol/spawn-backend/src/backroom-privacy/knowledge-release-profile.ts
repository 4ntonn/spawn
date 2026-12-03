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

export function hasOnlyDataFields(input: unknown, fields: readonly string[]): input is Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Reflect.ownKeys(input).length !== fields.length) return false;
  return fields.every(k => {
    const field = Object.getOwnPropertyDescriptor(input, k);
    return field?.enumerable && 'value' in field;
  });
}

export function isReleaseKeyBinding(input: unknown): input is ReleaseKeyBinding {
  if (!hasOnlyDataFields(input, ['issuerId', 'installationId', 'keyEpoch', 'ed25519KeyId', 'mlDsa65KeyId'])) return false;
  const b = input as ReleaseKeyBinding;
  return isId(b.issuerId) && (b.installationId === null || isId(b.installationId)) &&
    Number.isSafeInteger(b.keyEpoch) && b.keyEpoch >= 1 &&
    isId(b.ed25519KeyId) && isId(b.mlDsa65KeyId) && b.ed25519KeyId !== b.mlDsa65KeyId;
}

/** Receives the result of the pinned Rings codec's knowledgeReleaseSigningBytes.
 * The restricted ASCII identifiers make the JSON representation unambiguous.
 * The zero byte terminates the header; the remaining payload is verbatim. */
export function dualReleaseSigningBytes(payload: Uint8Array, binding: ReleaseKeyBinding): Uint8Array<ArrayBuffer> {
  if (!(payload instanceof Uint8Array) || !payload.length || !isReleaseKeyBinding(binding)) {
    throw new TypeError('INVALID_RELEASE_SIGNING_INPUT');
  }
  const header = encoder.encode(JSON.stringify([
    DUAL_RELEASE_PROFILE, binding.issuerId, binding.installationId, binding.keyEpoch,
    binding.ed25519KeyId, binding.mlDsa65KeyId,
  ]));
  const message = new Uint8Array(header.length + 1 + payload.length);
  message.set(header);
  message.set(payload, header.length + 1);
  return message;
}
