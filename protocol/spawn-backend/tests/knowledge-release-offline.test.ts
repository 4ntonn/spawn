import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { encodeOfflineReleaseReceipt, verifyOfflineKnowledgeRelease, type OfflineReleaseCodec } from '../src/backroom-privacy/knowledge-release-offline.ts';

const fixtures = new URL('../../tests/fixtures/knowledge-release-offline-v1/', import.meta.url);
const receipt = JSON.parse(readFileSync(new URL('release.json', fixtures), 'utf8'));
const policy = JSON.parse(readFileSync(new URL('receiver-policy.json', fixtures), 'utf8'));

test('serializing an attestation copies only the exact selection and its detached signatures', () => {
  const native = { canonicalRelease: receipt.canonicalRelease, evidence: {
    ...structuredClone(receipt.evidence), ed25519: Buffer.from(receipt.evidence.ed25519, 'base64'),
    mlDsa65: Buffer.from(receipt.evidence.mlDsa65, 'base64'), localMetadata: 'private',
  }, localPolicy: policy };
  const encoded = encodeOfflineReleaseReceipt(native);
  native.evidence.binding.keyEpoch++;
  native.evidence.ed25519.fill(0);
  expect(JSON.parse(JSON.stringify(encoded))).toEqual(receipt);
  expect(() => encodeOfflineReleaseReceipt({ ...native, evidence: { ...native.evidence, mlDsa65: new Uint8Array() } }))
    .toThrow('INVALID_RELEASE_ATTESTATION');
});

test('the SDK requires the signature callback to have verified the fixture', async () => {
  const skip: OfflineReleaseCodec = { async verifyAttestedKnowledgeRelease() { return {}; } };
  const ignoreFailure: OfflineReleaseCodec = {
    async verifyAttestedKnowledgeRelease(envelope, _scope, trustedBinding, verify) {
      verify({ payload: Uint8Array.of(0), evidence: envelope.evidence, trustedBinding });
      return {};
    },
  };
  for (const codec of [skip, ignoreFailure]) {
    expect(await verifyOfflineKnowledgeRelease(codec, receipt, policy, policy.observedAtMs))
      .toMatchObject({ ok: false, reason: 'signature_refused' });
  }
});

test('a trust snapshot from the future refuses before verification', async () => {
  const check = vi.fn(async () => ({}));
  expect(await verifyOfflineKnowledgeRelease({ verifyAttestedKnowledgeRelease: check }, receipt, policy, policy.observedAtMs - 1))
    .toMatchObject({ ok: false, reason: 'invalid_policy' });
  expect(check).not.toHaveBeenCalled();
});

test('verification and the reported identifiers use the receiver inputs as they were when called', async () => {
  const local = structuredClone(policy);
  const packet = structuredClone(receipt);
  let observedScope;
  const paused: OfflineReleaseCodec = {
    async verifyAttestedKnowledgeRelease(envelope, scope, trustedBinding, verify) {
      await Promise.resolve();
      observedScope = scope;
      // Fixture-only signing domain. The cross-repo suite runs the installed Rings codec.
      const payload = Buffer.from('backrooms.knowledge.release-selection.signature.v1\n' + envelope.canonicalRelease);
      return verify({ payload, evidence: envelope.evidence, trustedBinding });
    },
  };
  const verdict = verifyOfflineKnowledgeRelease(paused, packet, local, local.observedAtMs);
  local.expected.recipient.audienceId = 'other';
  local.expected.source.ownerId = 'other';
  local.expected.manifestSha256 = 'b'.repeat(64);
  local.trustedKeys.binding.keyEpoch++;
  local.policyEpoch++;
  packet.evidence.binding.keyEpoch++;
  packet.evidence.ed25519 = '';
  packet.canonicalRelease = '';
  expect(await verdict).toMatchObject({ ok: true, manifestSha256: policy.expected.manifestSha256,
    keyEpoch: policy.trustedKeys.binding.keyEpoch, policyEpoch: policy.policyEpoch });
  expect(observedScope).toEqual(policy.expected);
});
