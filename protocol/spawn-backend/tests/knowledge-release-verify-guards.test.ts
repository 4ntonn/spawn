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

  test('dualReleaseForkAuthorizer refuses missing, empty, whitespace, blank-rendering, control-only, or non-string fences', async () => {
    for (const badFence of [undefined, null, '', '   ', '\u2800', '\u200b', '\u3164', '\u0085', '\u0000', '\u0007', '\uFFF9', '\u{13430}', 123, {}]) {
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
      { ownerId: '   ', projectId: 'project-a', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: '\u2800', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: 'project-a', roomId: '\u200b' },
      { ownerId: '\u0000', projectId: 'project-a', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: '\u0007', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: 'project-a', roomId: '\u0085' },
      { ownerId: '\uFFF9', projectId: 'project-a', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: '\u{13430}', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: 'project-a', roomId: '\uFFF9' },
      { ownerId: '\u0301', projectId: 'project-a', roomId: 'room-A' },
      { ownerId: 'owner-a', projectId: '\u20e3', roomId: 'room-A' },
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

  test('dualReleaseForkAuthorizer refuses accessor or changing proxy fence/state snapshots and returns captured fence', async () => {
    let fenceReads = 0;
    const alternatingGetterSnapshot = {
      state: 'current',
      get fence() {
        fenceReads += 1;
        return fenceReads <= 2 ? 'grant-epoch-1' : 'tampered-fence';
      },
      source: validSource,
      trustedBinding: trusted,
      evidence,
    };
    const getterGate = dualReleaseForkAuthorizer(
      codec,
      async () => alternatingGetterSnapshot as never,
    );
    await expect(getterGate(scope, req, validCanonical)).resolves.toEqual({
      state: 'refused',
    });

    let proxyReads = 0;
    const changingProxySnapshot = new Proxy(
      {
        state: 'current',
        fence: 'grant-epoch-1',
        source: validSource,
        trustedBinding: trusted,
        evidence,
      },
      {
        getOwnPropertyDescriptor(target, prop) {
          if (prop === 'fence') {
            proxyReads += 1;
            return {
              configurable: true,
              enumerable: true,
              value: proxyReads === 1 ? 'grant-epoch-1' : 'tampered-fence',
            };
          }
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
        get(target, prop, receiver) {
          if (prop === 'fence') {
            proxyReads += 1;
            return proxyReads <= 2 ? 'grant-epoch-1' : 'tampered-fence';
          }
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const proxyGate = dualReleaseForkAuthorizer(
      codec,
      async () => changingProxySnapshot as never,
    );
    await expect(proxyGate(scope, req, validCanonical)).resolves.toEqual({
      state: 'current',
      fence: 'grant-epoch-1',
    });
    expect(proxyReads).toBe(1);

    const throwingGetterSnapshot = {
      state: 'current',
      get fence() {
        throw new Error('boom');
      },
      source: validSource,
      trustedBinding: trusted,
      evidence,
    };
    const throwingGate = dualReleaseForkAuthorizer(
      codec,
      async () => throwingGetterSnapshot as never,
    );
    await expect(throwingGate(scope, req, validCanonical)).resolves.toEqual({
      state: 'refused',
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
