import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  encodeOfflineReleaseReceipt,
  verifyOfflineKnowledgeRelease,
  type OfflineReleaseCodec,
} from '../src/backroom-privacy/knowledge-release-offline.ts';

const fixtures = new URL('../../tests/fixtures/knowledge-release-offline-v1/', import.meta.url);
const receipt = JSON.parse(readFileSync(new URL('release.json', fixtures), 'utf8'));
const policy = JSON.parse(readFileSync(new URL('receiver-policy.json', fixtures), 'utf8'));
const validPayload = Buffer.from('backrooms.knowledge.release-selection.signature.v1\n' + receipt.canonicalRelease);

test('encodeOfflineReleaseReceipt fails with INVALID_RELEASE_ATTESTATION on null/non-object and rejects getter double-reads', () => {
  expect(() => encodeOfflineReleaseReceipt(null as never)).toThrow('INVALID_RELEASE_ATTESTATION');
  expect(() => encodeOfflineReleaseReceipt(undefined as never)).toThrow('INVALID_RELEASE_ATTESTATION');

  const validEd = Buffer.from(receipt.evidence.ed25519, 'base64');
  const validMl = Buffer.from(receipt.evidence.mlDsa65, 'base64');
  let reads = 0;
  const evidence = {
    profile: receipt.evidence.profile,
    binding: structuredClone(receipt.evidence.binding),
    mlDsa65: validMl,
  };
  Object.defineProperty(evidence, 'ed25519', {
    enumerable: true,
    get() {
      reads += 1;
      return reads <= 2 ? validEd : Buffer.alloc(1, 0xff);
    },
  });

  expect(() =>
    encodeOfflineReleaseReceipt({ canonicalRelease: receipt.canonicalRelease, evidence } as never),
  ).toThrow('INVALID_RELEASE_ATTESTATION');
});

test('verifyOfflineKnowledgeRelease isolates codec arguments so codec mutations cannot forge the verdict or corrupt buffers', async () => {
  const mutatingCodec: OfflineReleaseCodec = {
    async verifyAttestedKnowledgeRelease(envelope, scope, trustedBinding, verify) {
      // Mutate every object and byte buffer passed to the codec before invoking verify.
      scope.releaseId = 'forged-release-id';
      scope.manifestSha256 = '0'.repeat(64);
      (trustedBinding.binding as { keyEpoch: number }).keyEpoch = 9999;
      (trustedBinding.ed25519PublicKey as Uint8Array).fill(0);
      const ev = envelope.evidence as { ed25519: Uint8Array; mlDsa65: Uint8Array; binding: { keyEpoch: number } };
      ev.binding.keyEpoch = 9999;
      ev.ed25519.fill(0);
      ev.mlDsa65.fill(0);
      return verify({ payload: validPayload, evidence: envelope.evidence, trustedBinding });
    },
  };

  const verdict = await verifyOfflineKnowledgeRelease(mutatingCodec, receipt, policy, policy.observedAtMs);
  expect(verdict).toMatchObject({
    ok: true,
    releaseId: policy.expected.releaseId,
    manifestSha256: policy.expected.manifestSha256,
    keyEpoch: policy.trustedKeys.binding.keyEpoch,
    policyEpoch: policy.policyEpoch,
  });
});

test('verifyOfflineKnowledgeRelease refuses if any verification callback invocation fails even if a later call succeeds', async () => {
  const failThenSucceed: OfflineReleaseCodec = {
    async verifyAttestedKnowledgeRelease(envelope, _scope, trustedBinding, verify) {
      const first = verify({ payload: Uint8Array.of(0), evidence: envelope.evidence, trustedBinding });
      expect(first.ok).toBe(false);
      return verify({ payload: validPayload, evidence: envelope.evidence, trustedBinding });
    },
  };

  const verdict = await verifyOfflineKnowledgeRelease(failThenSucceed, receipt, policy, policy.observedAtMs);
  expect(verdict).toMatchObject({ ok: false, reason: 'signature_refused' });
});

test('encodeOfflineReleaseReceipt rejects Uint8Array subclasses spoofing length or byteLength', () => {
  class SpoofedBytes extends Uint8Array {
    private readonly fakeLen: number;
    constructor(actualLen: number, fakeLen: number) {
      super(actualLen);
      this.fakeLen = fakeLen;
    }
    override get length() {
      return this.fakeLen;
    }
    override get byteLength() {
      return this.fakeLen;
    }
  }

  const validEd = Buffer.from(receipt.evidence.ed25519, 'base64');
  const validMl = Buffer.from(receipt.evidence.mlDsa65, 'base64');
  const baseEvidence = {
    profile: receipt.evidence.profile,
    binding: structuredClone(receipt.evidence.binding),
    ed25519: validEd,
    mlDsa65: validMl,
  };

  expect(() =>
    encodeOfflineReleaseReceipt({
      canonicalRelease: receipt.canonicalRelease,
      evidence: {
        ...baseEvidence,
        ed25519: new SpoofedBytes(1, 64),
      },
    }),
  ).toThrow('INVALID_RELEASE_ATTESTATION');

  expect(() =>
    encodeOfflineReleaseReceipt({
      canonicalRelease: receipt.canonicalRelease,
      evidence: {
        ...baseEvidence,
        mlDsa65: new SpoofedBytes(1, 3309),
      },
    }),
  ).toThrow('INVALID_RELEASE_ATTESTATION');
});

test('encodeOfflineReleaseReceipt and verifyOfflineKnowledgeRelease refuse empty, blank-rendering, and control-only identifiers or canonicalRelease', async () => {
  const validEd = Buffer.from(receipt.evidence.ed25519, 'base64');
  const validMl = Buffer.from(receipt.evidence.mlDsa65, 'base64');
  const blanks = ['', '   ', '\u2800', '\u200b', '\u3164', '\u0085', '\u0000', '\u0007', '\uFFF9', '\u{13430}', '\u0301', '\u20e3'];
  let codecCalls = 0;
  const codec: OfflineReleaseCodec = {
    async verifyAttestedKnowledgeRelease() {
      codecCalls += 1;
      return {};
    },
  };

  for (const blank of blanks) {
    expect(() =>
      encodeOfflineReleaseReceipt({
        canonicalRelease: blank,
        evidence: {
          profile: receipt.evidence.profile,
          binding: structuredClone(receipt.evidence.binding),
          ed25519: validEd,
          mlDsa65: validMl,
        },
      }),
    ).toThrow('INVALID_RELEASE_ATTESTATION');

    const badReceipt = { ...structuredClone(receipt), canonicalRelease: blank };
    expect(await verifyOfflineKnowledgeRelease(codec, badReceipt, policy, policy.observedAtMs)).toMatchObject({
      ok: false,
      reason: 'invalid_receipt',
    });

    for (const mutate of [
      (p: typeof policy) => { p.expected.source.ownerId = blank; },
      (p: typeof policy) => { p.expected.source.projectId = blank; },
      (p: typeof policy) => { p.expected.source.roomId = blank; },
      (p: typeof policy) => { p.expected.recipient.ownerId = blank; },
      (p: typeof policy) => { p.expected.recipient.projectId = blank; },
      (p: typeof policy) => { p.expected.recipient.audienceId = blank; },
      (p: typeof policy) => { p.expected.releaseId = blank; },
      (p: typeof policy) => { p.trustedKeys.source.ownerId = blank; },
      (p: typeof policy) => { p.trustedKeys.source.projectId = blank; },
      (p: typeof policy) => { p.trustedKeys.source.roomId = blank; },
    ]) {
      const badPolicy = structuredClone(policy);
      mutate(badPolicy);
      expect(await verifyOfflineKnowledgeRelease(codec, receipt, badPolicy, policy.observedAtMs)).toMatchObject({
        ok: false,
        reason: 'invalid_policy',
      });
    }
  }

  expect(codecCalls).toBe(0);
});

test('verifyOfflineKnowledgeRelease refuses zero observedAtMs and checkedAtMs as invalid_policy', async () => {
  let codecCalls = 0;
  const codec: OfflineReleaseCodec = {
    async verifyAttestedKnowledgeRelease() {
      codecCalls += 1;
      return { ok: true };
    },
  };

  const zeroObservedPolicy = { ...structuredClone(policy), observedAtMs: 0 };
  expect(await verifyOfflineKnowledgeRelease(codec, receipt, zeroObservedPolicy, 0)).toMatchObject({
    ok: false,
    reason: 'invalid_policy',
  });
  expect(await verifyOfflineKnowledgeRelease(codec, receipt, zeroObservedPolicy, policy.observedAtMs)).toMatchObject({
    ok: false,
    reason: 'invalid_policy',
  });
  expect(await verifyOfflineKnowledgeRelease(codec, receipt, policy, 0)).toMatchObject({
    ok: false,
    reason: 'invalid_policy',
  });
  expect(codecCalls).toBe(0);
});
