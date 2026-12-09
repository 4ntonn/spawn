import { createPublicKey, verify } from 'node:crypto';
import type { VerifiedForkHost } from './knowledge-fork-coordinator.ts';
import {
  DUAL_RELEASE_PROFILE, dualReleaseSigningBytes, hasOnlyDataFields, isReleaseKeyBinding,
  type ReleaseKeyBinding, type TrustedReleaseKeys,
} from './knowledge-release-profile.ts';

export { DUAL_RELEASE_PROFILE, dualReleaseSigningBytes } from './knowledge-release-profile.ts';
export type { DualReleaseEvidence, ReleaseKeyBinding, TrustedReleaseKeys } from './knowledge-release-profile.ts';

type Verification =
  | { ok: true }
  | { ok: false; reason: 'unsupported_profile' | 'untrusted_binding' | 'invalid_evidence' | 'invalid_public_key' | 'invalid_signature' };

function publicKey(der: Uint8Array, type: 'ed25519' | 'ml-dsa-65') {
  if (!(der instanceof Uint8Array) || der.byteLength !== (type === 'ed25519' ? 44 : 1974)) {
    throw new TypeError('INVALID_RELEASE_KEY');
  }
  const key = createPublicKey({ key: Buffer.from(der), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== type || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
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
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid_evidence' };
  const { payload, evidence, trustedBinding } = input;
  if (!hasOnlyDataFields(evidence, ['profile', 'binding', 'ed25519', 'mlDsa65'])) return { ok: false, reason: 'invalid_evidence' };
  const e = evidence;
  if (e.profile !== DUAL_RELEASE_PROFILE) return { ok: false, reason: 'unsupported_profile' };
  if (!isReleaseKeyBinding(e.binding) || !isReleaseKeyBinding(trustedBinding?.binding) ||
      !sameBinding(e.binding, trustedBinding.binding)) return { ok: false, reason: 'untrusted_binding' };
  if (!(payload instanceof Uint8Array) || !payload.length ||
      !(e.ed25519 instanceof Uint8Array) || e.ed25519.byteLength !== 64 ||
      !(e.mlDsa65 instanceof Uint8Array) || e.mlDsa65.byteLength !== 3309) return { ok: false, reason: 'invalid_evidence' };
  let edKey, pqKey;
  try {
    edKey = publicKey(trustedBinding.ed25519PublicKey, 'ed25519');
    pqKey = publicKey(trustedBinding.mlDsa65PublicKey, 'ml-dsa-65');
  } catch {
    return { ok: false, reason: 'invalid_public_key' };
  }
  const bytes = dualReleaseSigningBytes(payload, trustedBinding.binding);
  try {
    if (verify(null, bytes, edKey, e.ed25519) && verify(null, bytes, pqKey, e.mlDsa65)) return { ok: true };
  } catch {
    // Malformed signature or unavailable native implementation also refuses.
  }
  return { ok: false, reason: 'invalid_signature' };
}

type ReleaseSource = Readonly<{ ownerId: string; projectId: string; roomId: string }>;

function isReleaseSource(value: unknown): value is ReleaseSource {
  if (!hasOnlyDataFields(value, ['ownerId', 'projectId', 'roomId'])) return false;
  const { ownerId, projectId, roomId } = value;
  return typeof ownerId === 'string' && ownerId.length > 0 &&
    typeof projectId === 'string' && projectId.length > 0 &&
    typeof roomId === 'string' && roomId.length > 0;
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
      if (!fenceField.ok || typeof fenceField.value !== 'string' || fenceField.value.trim().length === 0) {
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
