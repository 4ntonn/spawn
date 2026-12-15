import {
  copyUint8Array, DUAL_RELEASE_PROFILE, hasOnlyDataFields, isReleaseKeyBinding,
  readOwnEnumerableData, snapshotReleaseKeyBinding,
  type DualReleaseEvidence, type TrustedReleaseKeys,
} from './knowledge-release-profile.ts';
import { verifyDualRelease } from './knowledge-release-verify.ts';

export const OFFLINE_RELEASE_VERIFIER = 'spawn.knowledge-release.offline-verifier.v1' as const;
export const OFFLINE_RELEASE_RECEIPT = 'spawn.knowledge-release.receipt.v1' as const;
export const OFFLINE_RELEASE_POLICY = 'spawn.knowledge-release.offline-policy.v1' as const;

/** Serialize the existing Rings attestation, retaining only the signed selection and detached evidence. */
export function encodeOfflineReleaseReceipt(attested: { canonicalRelease: string; evidence: DualReleaseEvidence }) {
  const canonicalReleaseField = readOwnEnumerableData(attested, 'canonicalRelease');
  const evidenceField = readOwnEnumerableData(attested, 'evidence');
  if (!canonicalReleaseField.ok || !evidenceField.ok) {
    throw new TypeError('INVALID_RELEASE_ATTESTATION');
  }
  const canonicalRelease = canonicalReleaseField.value;
  const evidence = evidenceField.value;
  const profileField = readOwnEnumerableData(evidence, 'profile');
  const bindingField = readOwnEnumerableData(evidence, 'binding');
  const ed25519Field = readOwnEnumerableData(evidence, 'ed25519');
  const mlDsa65Field = readOwnEnumerableData(evidence, 'mlDsa65');
  if (!visibleText(canonicalRelease) || !profileField.ok || !bindingField.ok || !ed25519Field.ok || !mlDsa65Field.ok) {
    throw new TypeError('INVALID_RELEASE_ATTESTATION');
  }
  const profile = profileField.value;
  const binding = snapshotReleaseKeyBinding(bindingField.value);
  const ed25519 = copyUint8Array(ed25519Field.value, 64);
  const mlDsa65 = copyUint8Array(mlDsa65Field.value, 3309);
  if (profile !== DUAL_RELEASE_PROFILE || !binding || !ed25519 || !mlDsa65) {
    throw new TypeError('INVALID_RELEASE_ATTESTATION');
  }
  return {
    schema: OFFLINE_RELEASE_RECEIPT, canonicalRelease,
    evidence: { profile, binding,
      ed25519: Buffer.from(ed25519.buffer, ed25519.byteOffset, ed25519.byteLength).toString('base64'),
      mlDsa65: Buffer.from(mlDsa65.buffer, mlDsa65.byteOffset, mlDsa65.byteLength).toString('base64') },
  } as const;
}

type Source = { ownerId: string; projectId: string; roomId: string };
type Recipient = { ownerId: string; projectId: string; audienceId: string };
type Purpose = 'derive' | 'evaluate' | 'retrieve' | 'review';
type Scope = { source: Source; recipient: Recipient; purpose: Purpose; releaseId: string; manifestSha256: string };

/** Use the locally installed, receiver-selected Rings client. The receipt never selects this code. */
export interface OfflineReleaseCodec {
  verifyAttestedKnowledgeRelease(
    envelope: { canonicalRelease: string; evidence: unknown },
    expected: Scope,
    trustedKeys: TrustedReleaseKeys & { source: Source },
    verify: typeof verifyDualRelease,
  ): Promise<unknown>;
}

type Refusal = 'invalid_policy' | 'unsupported_policy' | 'verifier_mismatch' | 'invalid_receipt' | 'unsupported_receipt'
  | 'unsupported_profile' | 'invalid_evidence' | 'scope_mismatch' | 'untrusted_source' | 'manifest_mismatch'
  | 'signature_refused' | 'invalid_release';

export type OfflineReleaseVerdict =
  | { ok: false; verifier: typeof OFFLINE_RELEASE_VERIFIER; reason: Refusal }
  | {
    ok: true; verifier: typeof OFFLINE_RELEASE_VERIFIER; profile: typeof DUAL_RELEASE_PROFILE;
    releaseId: string; manifestSha256: string; keyEpoch: number; policyEpoch: number;
    observedAtMs: number; checkedAtMs: number; trustAgeMs: number;
    currentReuse: 'requires_live_authority'; correctionStatus: 'unknown';
  };

function refuse(reason: Refusal): OfflineReleaseVerdict {
  return { ok: false, verifier: OFFLINE_RELEASE_VERIFIER, reason };
}

function base64(value: unknown, bytes: number): Buffer | undefined {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(bytes / 3)) return;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === bytes && decoded.toString('base64') === value) return decoded;
}

const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\p{Cf}\p{Mn}\p{Me}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;

function visibleText(value: unknown): value is string {
  return typeof value === 'string' && value.replace(BLANK_RENDERING, '').length > 0;
}

function source(value: unknown): Source | undefined {
  if (!hasOnlyDataFields(value, ['ownerId', 'projectId', 'roomId'])) return;
  const { ownerId, projectId, roomId } = value;
  if (visibleText(ownerId) && visibleText(projectId) && visibleText(roomId)) {
    return { ownerId, projectId, roomId };
  }
}

function scope(value: unknown): Scope | undefined {
  if (!hasOnlyDataFields(value, ['source', 'recipient', 'purpose', 'releaseId', 'manifestSha256'])) return;
  const expectedSource = source(value.source);
  const { recipient, purpose, releaseId, manifestSha256 } = value;
  if (!expectedSource || !hasOnlyDataFields(recipient, ['ownerId', 'projectId', 'audienceId'])) return;
  const { ownerId, projectId, audienceId } = recipient;
  if (!visibleText(ownerId) || !visibleText(projectId) || !visibleText(audienceId) ||
      !visibleText(releaseId) || typeof manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifestSha256) ||
      (purpose !== 'derive' && purpose !== 'evaluate' && purpose !== 'retrieve' && purpose !== 'review')) return;
  return { source: expectedSource, recipient: { ownerId, projectId, audienceId }, purpose, releaseId, manifestSha256 };
}

function trust(value: unknown): (TrustedReleaseKeys & { source: Source }) | undefined {
  if (!hasOnlyDataFields(value, ['source', 'binding', 'ed25519PublicKey', 'mlDsa65PublicKey']) ||
      !isReleaseKeyBinding(value.binding)) return;
  const authorizedSource = source(value.source);
  const ed25519PublicKey = base64(value.ed25519PublicKey, 44);
  const mlDsa65PublicKey = base64(value.mlDsa65PublicKey, 1974);
  if (authorizedSource && ed25519PublicKey && mlDsa65PublicKey) {
    return { source: authorizedSource, binding: { ...value.binding }, ed25519PublicKey, mlDsa65PublicKey };
  }
}

function instant(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Authenticates a retained selection under a separately acquired local policy. The observation
 * time describes the receiver's policy snapshot. It cannot date the signatures or establish
 * whether the source has since corrected the release. New use requires the ordinary live fence.
 */
export async function verifyOfflineKnowledgeRelease(
  codec: OfflineReleaseCodec, receipt: unknown, policy: unknown, checkedAtMs = Date.now(),
): Promise<OfflineReleaseVerdict> {
  if (!hasOnlyDataFields(policy, ['schema', 'verifier', 'policyEpoch', 'observedAtMs', 'expected', 'trustedKeys'])) {
    return refuse('invalid_policy');
  }
  if (policy.schema !== OFFLINE_RELEASE_POLICY) return refuse('unsupported_policy');
  if (policy.verifier !== OFFLINE_RELEASE_VERIFIER) return refuse('verifier_mismatch');
  const { observedAtMs, policyEpoch } = policy;
  if (!instant(policyEpoch) || policyEpoch < 1 || !instant(observedAtMs) || !instant(checkedAtMs) ||
      observedAtMs > checkedAtMs) return refuse('invalid_policy');
  const expected = scope(policy.expected);
  const trustedKeys = trust(policy.trustedKeys);
  if (!expected || !trustedKeys) return refuse('invalid_policy');

  if (!hasOnlyDataFields(receipt, ['schema', 'canonicalRelease', 'evidence'])) return refuse('invalid_receipt');
  if (receipt.schema !== OFFLINE_RELEASE_RECEIPT) return refuse('unsupported_receipt');
  const { canonicalRelease, evidence } = receipt;
  if (!visibleText(canonicalRelease)) return refuse('invalid_receipt');
  if (!hasOnlyDataFields(evidence, ['profile', 'binding', 'ed25519', 'mlDsa65'])) return refuse('invalid_evidence');
  if (evidence.profile !== DUAL_RELEASE_PROFILE) return refuse('unsupported_profile');
  if (!isReleaseKeyBinding(evidence.binding)) return refuse('invalid_evidence');
  const ed25519 = base64(evidence.ed25519, 64);
  const mlDsa65 = base64(evidence.mlDsa65, 3309);
  if (!ed25519 || !mlDsa65) return refuse('invalid_evidence');
  const signatures = { profile: DUAL_RELEASE_PROFILE, binding: { ...evidence.binding }, ed25519, mlDsa65 };

  const codecSignatures = {
    profile: signatures.profile,
    binding: { ...signatures.binding },
    ed25519: Buffer.from(signatures.ed25519),
    mlDsa65: Buffer.from(signatures.mlDsa65),
  };
  const codecExpected: Scope = {
    source: { ...expected.source },
    recipient: { ...expected.recipient },
    purpose: expected.purpose,
    releaseId: expected.releaseId,
    manifestSha256: expected.manifestSha256,
  };
  const codecTrustedKeys = {
    source: { ...trustedKeys.source },
    binding: { ...trustedKeys.binding },
    ed25519PublicKey: Buffer.from(trustedKeys.ed25519PublicKey),
    mlDsa65PublicKey: Buffer.from(trustedKeys.mlDsa65PublicKey),
  };

  let verifiedCount = 0;
  let failed = false;
  try {
    await codec.verifyAttestedKnowledgeRelease({ canonicalRelease, evidence: codecSignatures }, codecExpected, codecTrustedKeys,
      ({ payload }) => {
        const verdict = verifyDualRelease({ payload, evidence: signatures, trustedBinding: trustedKeys });
        if (verdict.ok) verifiedCount += 1;
        else failed = true;
        return verdict;
      });
  } catch (error) {
    if (error instanceof Error) {
      switch (error.message) {
        case 'release_scope_mismatch': return refuse('scope_mismatch');
        case 'release_untrusted_source': return refuse('untrusted_source');
        case 'release_manifest_mismatch': return refuse('manifest_mismatch');
        case 'release_dual_signature_invalid': return refuse('signature_refused');
      }
    }
    return refuse('invalid_release');
  }
  if (failed || verifiedCount !== 1) return refuse('signature_refused');
  return {
    ok: true, verifier: OFFLINE_RELEASE_VERIFIER, profile: DUAL_RELEASE_PROFILE, releaseId: expected.releaseId,
    manifestSha256: expected.manifestSha256, keyEpoch: trustedKeys.binding.keyEpoch, policyEpoch,
    observedAtMs, checkedAtMs, trustAgeMs: checkedAtMs - observedAtMs,
    currentReuse: 'requires_live_authority', correctionStatus: 'unknown',
  };
}
