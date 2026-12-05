import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  DUAL_RELEASE_PROFILE,
  dualReleaseForkAuthorizer,
  dualReleaseSigningBytes,
  verifyDualRelease,
  type DualReleaseEvidence,
  type ReleaseKeyBinding,
} from '../src/backroom-privacy/knowledge-release-verify.ts';

const binding: ReleaseKeyBinding = {
  issuerId: 'room-A',
  installationId: null,
  keyEpoch: 1,
  ed25519KeyId: 'ed-a',
  mlDsa65KeyId: 'pq-a',
};
const ed = generateKeyPairSync('ed25519');
const pq = generateKeyPairSync('ml-dsa-65');
const trusted = {
  binding,
  ed25519PublicKey: ed.publicKey.export({ format: 'der', type: 'spki' }),
  mlDsa65PublicKey: pq.publicKey.export({ format: 'der', type: 'spki' }),
};
const payload = new Uint8Array([1, 2, 3, 4, 5]);
const signingBytes = dualReleaseSigningBytes(payload, binding);
const evidence: DualReleaseEvidence = {
  profile: DUAL_RELEASE_PROFILE,
  binding,
  ed25519: sign(null, signingBytes, ed.privateKey),
  mlDsa65: sign(null, signingBytes, pq.privateKey),
};
const scope = { ownerId: 'receiver', projectId: 'project' };
const req = { releaseId: 'selected', manifestSha256: '1'.repeat(64) };
const validSource = { ownerId: 'owner-a', projectId: 'project-a', roomId: 'room-A' };
const codec = {
  decodeCanonicalKnowledgeReleaseSelection: (s: string) =>
    JSON.parse(s) as { source: typeof validSource; bytes: number[] },
  knowledgeReleaseSigningBytes: (release: unknown) =>
    new Uint8Array((release as { bytes: number[] }).bytes),
};
const validCanonical = JSON.stringify({ source: validSource, bytes: [...payload] });

describe('knowledge-release-verify fail-closed snapshot and input guards', () => {
  test('dualReleaseForkAuthorizer refuses null/non-object resolver snapshots without throwing', async () => {
    for (const badSnapshot of [null, undefined, 'current', 42]) {
      const gate = dualReleaseForkAuthorizer(
        codec,
        async () => badSnapshot as never,
      );
      await expect(gate(scope, req, validCanonical)).resolves.toEqual({
        state: 'refused',
      });
    }
  });

  test('dualReleaseForkAuthorizer refuses missing, empty, whitespace, or non-string fences', async () => {
    for (const badFence of [undefined, null, '', '   ', 123, {}]) {
      const gate = dualReleaseForkAuthorizer(
        codec,
        async () =>
          ({
            state: 'current',
            fence: badFence,
            source: validSource,
            trustedBinding: trusted,
            evidence,
          }) as never,
      );
      await expect(gate(scope, req, validCanonical)).resolves.toEqual({
        state: 'refused',
      });
    }
  });

  test('dualReleaseForkAuthorizer refuses missing, empty, or non-string source fields even when snapshot and release match', async () => {
    for (const badSource of [
      {},
      { ownerId: '', projectId: 'project-a', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: '', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: 'project-a', roomId: '' },
      { ownerId: 123, projectId: 'project-a', roomId: 'room-A' },
      { ...validSource, extra: 'unexpected' },
    ]) {
      const matchingCanonical = JSON.stringify({
        source: badSource,
        bytes: [...payload],
      });
      const gate = dualReleaseForkAuthorizer(
        codec,
        async () =>
          ({
            state: 'current',
            fence: 'grant-epoch-1',
            source: badSource,
            trustedBinding: trusted,
            evidence,
          }) as never,
      );
      await expect(gate(scope, req, matchingCanonical)).resolves.toEqual({
        state: 'refused',
      });
    }

    // Valid control succeeds.
    const validGate = dualReleaseForkAuthorizer(codec, async () => ({
      state: 'current',
      fence: 'grant-epoch-1',
      source: validSource,
      trustedBinding: trusted,
      evidence,
    }));
    await expect(validGate(scope, req, validCanonical)).resolves.toEqual({
      state: 'current',
      fence: 'grant-epoch-1',
    });
  });

  test('verifyDualRelease fails closed on null or non-object input without throwing TypeError', () => {
    for (const badInput of [null, undefined, 'bad', 123]) {
      expect(verifyDualRelease(badInput as never)).toEqual({
        ok: false,
        reason: 'invalid_evidence',
      });
    }
    expect(
      verifyDualRelease({ payload, evidence, trustedBinding: trusted }),
    ).toEqual({ ok: true });
  });
});
