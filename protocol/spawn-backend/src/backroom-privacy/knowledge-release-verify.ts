import { createPublicKey, verify } from 'node:crypto';
import type { VerifiedForkHost } from './knowledge-fork-coordinator.ts';
import {
  copyUint8Array, DUAL_RELEASE_PROFILE, dualReleaseSigningBytes, hasOnlyDataFields,
  readOwnEnumerableData, snapshotDataFields, snapshotReleaseKeyBinding,
  type ReleaseKeyBinding, type TrustedReleaseKeys,
} from './knowledge-release-profile.ts';

export { DUAL_RELEASE_PROFILE, dualReleaseSigningBytes } from './knowledge-release-profile.ts';
export type { DualReleaseEvidence, ReleaseKeyBinding, TrustedReleaseKeys } from './knowledge-release-profile.ts';

type Verification =
  | { ok: true }
  | { ok: false; reason: 'unsupported_profile' | 'untrusted_binding' | 'invalid_evidence' | 'invalid_public_key' | 'invalid_signature' };

function publicKey(der: unknown, type: 'ed25519' | 'ml-dsa-65') {
  const bytes = copyUint8Array(der, type === 'ed25519' ? 44 : 1974);
  if (!bytes) {
    throw new TypeError('INVALID_RELEASE_KEY');
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const key = createPublicKey({ key: buf, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== type || !key.export({ format: 'der', type: 'spki' }).equals(buf)) {
    throw new TypeError('INVALID_RELEASE_KEY');
  }
  return key;
}

function sameBinding(a: ReleaseKeyBinding, b: ReleaseKeyBinding): boolean {
  return a.issuerId === b.issuerId && a.installationId === b.installationId &&
    a.keyEpoch === b.keyEpoch && a.ed25519KeyId === b.ed25519KeyId && a.mlDsa65KeyId === b.mlDsa65KeyId;
}

/** Keys come from the receiver's independently authenticated local policy.
 * A successful result authenticates the payload and binding. The host resolves
 * delegation, current permission and expiry separately. */
export function verifyDualRelease(input: {
  payload: Uint8Array; evidence: unknown; trustedBinding: TrustedReleaseKeys;
}): Verification {
  const payloadField = readOwnEnumerableData(input, 'payload');
  const evidenceField = readOwnEnumerableData(input, 'evidence');
  const trustedField = readOwnEnumerableData(input, 'trustedBinding');
  if (!payloadField.ok || !evidenceField.ok || !trustedField.ok) return { ok: false, reason: 'invalid_evidence' };
  const e = snapshotDataFields(evidenceField.value, ['profile', 'binding', 'ed25519', 'mlDsa65']);
  if (!e) return { ok: false, reason: 'invalid_evidence' };
  if (e.profile !== DUAL_RELEASE_PROFILE) return { ok: false, reason: 'unsupported_profile' };
  const evidenceBinding = snapshotReleaseKeyBinding(e.binding);
  const trustedBindingField = readOwnEnumerableData(trustedField.value, 'binding');
  const trustedKeyBinding = trustedBindingField.ok ? snapshotReleaseKeyBinding(trustedBindingField.value) : null;
  if (!evidenceBinding || !trustedKeyBinding || !sameBinding(evidenceBinding, trustedKeyBinding)) {
    return { ok: false, reason: 'untrusted_binding' };
  }
  const payloadBytes = copyUint8Array(payloadField.value);
  const edSig = copyUint8Array(e.ed25519, 64);
  const pqSig = copyUint8Array(e.mlDsa65, 3309);
  if (!payloadBytes || !edSig || !pqSig) return { ok: false, reason: 'invalid_evidence' };
  const edKeyField = readOwnEnumerableData(trustedField.value, 'ed25519PublicKey');
  const pqKeyField = readOwnEnumerableData(trustedField.value, 'mlDsa65PublicKey');
  if (!edKeyField.ok || !pqKeyField.ok) return { ok: false, reason: 'invalid_public_key' };
  let edKey, pqKey;
  try {
    edKey = publicKey(edKeyField.value, 'ed25519');
    pqKey = publicKey(pqKeyField.value, 'ml-dsa-65');
  } catch {
    return { ok: false, reason: 'invalid_public_key' };
  }
  const bytes = dualReleaseSigningBytes(payloadBytes, trustedKeyBinding);
  try {
    if (verify(null, bytes, edKey, edSig) && verify(null, bytes, pqKey, pqSig)) return { ok: true };
  } catch {
    // Malformed signature or unavailable native implementation also refuses.
  }
  return { ok: false, reason: 'invalid_signature' };
}

type ReleaseSource = Readonly<{ ownerId: string; projectId: string; roomId: string }>;

const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\p{Cf}\p{Mn}\p{Me}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;

function visibleText(value: unknown): value is string {
  return typeof value === 'string' && value.replace(BLANK_RENDERING, '').length > 0;
}

function isReleaseSource(value: unknown): value is ReleaseSource {
  if (!hasOnlyDataFields(value, ['ownerId', 'projectId', 'roomId'])) return false;
  const { ownerId, projectId, roomId } = value;
  return visibleText(ownerId) && visibleText(projectId) && visibleText(roomId);
}

type ResolveRelease = (
  ...args: Parameters<VerifiedForkHost['authorize']>
) => Promise<
  | { state: 'pending' | 'refused' }
  | { state: 'current'; fence: string; source: ReleaseSource; trustedBinding: TrustedReleaseKeys; evidence: unknown }
>;

function readOwnDataField(value: object, key: string): { ok: true; value: unknown } | { ok: false } {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !('value' in descriptor)) return { ok: false };
  return { ok: true, value: descriptor.value };
}

/** Installs the optional dual-signature policy at the normal fork authority
 * boundary. The trusted host resolves its existing grant, admitted key pair and
 * evidence in one snapshot; its fence must cover all three until commit. */
export function dualReleaseForkAuthorizer(
  codec: { decodeCanonicalKnowledgeReleaseSelection(s: string): { source: ReleaseSource }; knowledgeReleaseSigningBytes(release: unknown): Uint8Array },
  resolve: ResolveRelease,
): VerifiedForkHost['authorize'] {
  return async (scope, request, canonical) => {
    const snapshot = await resolve(scope, request, canonical);
    if (!snapshot || typeof snapshot !== 'object') return { state: 'refused' };
    try {
      const stateField = readOwnDataField(snapshot, 'state');
      if (!stateField.ok) return { state: 'refused' };
      const state = stateField.value;
      if (state === 'pending') return { state: 'pending' };
      if (state !== 'current') return { state: 'refused' };
      const fenceField = readOwnDataField(snapshot, 'fence');
      if (!fenceField.ok || !visibleText(fenceField.value)) {
        return { state: 'refused' };
      }
      const fence = fenceField.value;
      const sourceField = readOwnDataField(snapshot, 'source');
      const bindingField = readOwnDataField(snapshot, 'trustedBinding');
      const evidenceField = readOwnDataField(snapshot, 'evidence');
      if (!sourceField.ok || !bindingField.ok || !evidenceField.ok) return { state: 'refused' };
      const release = codec.decodeCanonicalKnowledgeReleaseSelection(canonical);
      const source = sourceField.value;
      if (!isReleaseSource(source) || !isReleaseSource(release?.source) ||
          source.ownerId !== release.source.ownerId ||
          source.projectId !== release.source.projectId || source.roomId !== release.source.roomId) return { state: 'refused' };
      const payload = codec.knowledgeReleaseSigningBytes(release);
      const result = verifyDualRelease({
        payload,
        evidence: evidenceField.value,
        trustedBinding: bindingField.value as TrustedReleaseKeys,
      });
      return result.ok ? { state: 'current', fence } : { state: 'refused' };
    } catch {
      return { state: 'refused' };
    }
  };
}
