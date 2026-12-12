import { generateKeyPairSync, sign } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, test } from 'vitest';
import {
  DUAL_RELEASE_PROFILE,
  dualReleaseSigningBytes,
  verifyDualRelease,
  type DualReleaseEvidence,
  type ReleaseKeyBinding,
} from '../src/backroom-privacy/knowledge-release-verify.ts';
import { encodeOfflineReleaseReceipt } from '../src/backroom-privacy/knowledge-release-offline.ts';

const binding: ReleaseKeyBinding = {
  issuerId: 'room-A',
  installationId: null,
  keyEpoch: 1,
  ed25519KeyId: 'ed-a',
  mlDsa65KeyId: 'pq-a',
};
const ed = generateKeyPairSync('ed25519');
const pq = generateKeyPairSync('ml-dsa-65');
const edDer = new Uint8Array(ed.publicKey.export({ format: 'der', type: 'spki' }));
const pqDer = new Uint8Array(pq.publicKey.export({ format: 'der', type: 'spki' }));
const trusted = {
  binding,
  ed25519PublicKey: edDer,
  mlDsa65PublicKey: pqDer,
};
const payload = new Uint8Array([1, 2, 3, 4, 5]);
const signingBytes = dualReleaseSigningBytes(payload, binding);
const edSig = new Uint8Array(sign(null, signingBytes, ed.privateKey));
const pqSig = new Uint8Array(sign(null, signingBytes, pq.privateKey));
const evidence: DualReleaseEvidence = {
  profile: DUAL_RELEASE_PROFILE,
  binding,
  ed25519: edSig,
  mlDsa65: pqSig,
};

function crossRealmBytes(bytes: Uint8Array): Uint8Array {
  return vm.runInNewContext(`new Uint8Array(${JSON.stringify(Array.from(bytes))})`) as Uint8Array;
}

function detachedBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes);
  structuredClone(copy.buffer, { transfer: [copy.buffer] });
  return copy;
}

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

describe('knowledge-release dual-signature hostile-input and cross-realm guards', () => {
  test('verifyDualRelease fails closed without throwing on throwing getters, accessors, and revoked proxies', () => {
    const throwingInput = {
      get payload() {
        throw new Error('boom-payload');
      },
      evidence,
      trustedBinding: trusted,
    };
    expect(verifyDualRelease(throwingInput as never)).toEqual({
      ok: false,
      reason: 'invalid_evidence',
    });

    let bindingReads = 0;
    const getterTrusted = {
      get binding() {
        bindingReads += 1;
        return bindingReads <= 2 ? binding : { ...binding, keyEpoch: 999 };
      },
      ed25519PublicKey: edDer,
      mlDsa65PublicKey: pqDer,
    };
    expect(
      verifyDualRelease({ payload, evidence, trustedBinding: getterTrusted as never }),
    ).toEqual({
      ok: false,
      reason: 'untrusted_binding',
    });
    expect(bindingReads).toBe(0);

    const throwingTrustedKey = {
      binding,
      get ed25519PublicKey() {
        throw new Error('boom-key');
      },
      mlDsa65PublicKey: pqDer,
    };
    expect(
      verifyDualRelease({ payload, evidence, trustedBinding: throwingTrustedKey as never }),
    ).toEqual({
      ok: false,
      reason: 'invalid_public_key',
    });

    const revokedInput = Proxy.revocable({ payload, evidence, trustedBinding: trusted }, {});
    revokedInput.revoke();
    expect(verifyDualRelease(revokedInput.proxy as never)).toEqual({
      ok: false,
      reason: 'invalid_evidence',
    });

    const revokedEvidence = Proxy.revocable({ ...evidence }, {});
    revokedEvidence.revoke();
    expect(
      verifyDualRelease({ payload, evidence: revokedEvidence.proxy, trustedBinding: trusted }),
    ).toEqual({
      ok: false,
      reason: 'invalid_evidence',
    });
  });

  test('verifyDualRelease snapshots evidence descriptors without invoking Proxy get traps', () => {
    let getTrapCalls = 0;
    const proxiedEvidence = new Proxy(
      { ...evidence },
      {
        get(target, prop, receiver) {
          getTrapCalls += 1;
          if (prop === 'profile') return 'forged-profile';
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    expect(
      verifyDualRelease({ payload, evidence: proxiedEvidence, trustedBinding: trusted }),
    ).toEqual({ ok: true });
    expect(getTrapCalls).toBe(0);
  });

  test('verifyDualRelease rejects spoofed-length, proxied, and detached Uint8Array inputs without throwing', () => {
    expect(
      verifyDualRelease({
        payload: new SpoofedBytes(0, 5),
        evidence,
        trustedBinding: trusted,
      }),
    ).toEqual({ ok: false, reason: 'invalid_evidence' });

    expect(
      verifyDualRelease({
        payload,
        evidence: { ...evidence, ed25519: new SpoofedBytes(1, 64) },
        trustedBinding: trusted,
      }),
    ).toEqual({ ok: false, reason: 'invalid_evidence' });

    expect(
      verifyDualRelease({
        payload,
        evidence: { ...evidence, mlDsa65: new SpoofedBytes(1, 3309) },
        trustedBinding: trusted,
      }),
    ).toEqual({ ok: false, reason: 'invalid_evidence' });

    expect(
      verifyDualRelease({
        payload,
        evidence,
        trustedBinding: { ...trusted, ed25519PublicKey: new SpoofedBytes(1, 44) },
      }),
    ).toEqual({ ok: false, reason: 'invalid_public_key' });

    expect(
      verifyDualRelease({
        payload: detachedBytes(payload),
        evidence,
        trustedBinding: trusted,
      }),
    ).toEqual({ ok: false, reason: 'invalid_evidence' });

    expect(
      verifyDualRelease({
        payload,
        evidence: { ...evidence, ed25519: detachedBytes(edSig) },
        trustedBinding: trusted,
      }),
    ).toEqual({ ok: false, reason: 'invalid_evidence' });

    expect(
      verifyDualRelease({
        payload,
        evidence,
        trustedBinding: { ...trusted, ed25519PublicKey: detachedBytes(edDer) },
      }),
    ).toEqual({ ok: false, reason: 'invalid_public_key' });

    expect(
      verifyDualRelease({
        payload: new Proxy(payload, {}),
        evidence,
        trustedBinding: trusted,
      }),
    ).toEqual({ ok: false, reason: 'invalid_evidence' });
  });

  test('dualReleaseSigningBytes, verifyDualRelease, and encodeOfflineReleaseReceipt accept genuine cross-realm Uint8Array values', () => {
    const xPayload = crossRealmBytes(payload);
    const xEdSig = crossRealmBytes(edSig);
    const xPqSig = crossRealmBytes(pqSig);
    const xEdDer = crossRealmBytes(edDer);
    const xPqDer = crossRealmBytes(pqDer);

    const xSigning = dualReleaseSigningBytes(xPayload, binding);
    expect(Buffer.from(xSigning).equals(Buffer.from(signingBytes))).toBe(true);

    expect(
      verifyDualRelease({
        payload: xPayload,
        evidence: { ...evidence, ed25519: xEdSig, mlDsa65: xPqSig },
        trustedBinding: { binding, ed25519PublicKey: xEdDer, mlDsa65PublicKey: xPqDer },
      }),
    ).toEqual({ ok: true });

    const encodedSameRealm = encodeOfflineReleaseReceipt({
      canonicalRelease: '{"test":true}',
      evidence,
    });
    const encodedCrossRealm = encodeOfflineReleaseReceipt({
      canonicalRelease: '{"test":true}',
      evidence: { ...evidence, ed25519: xEdSig, mlDsa65: xPqSig },
    });
    expect(encodedCrossRealm).toEqual(encodedSameRealm);
  });

  test('encodeOfflineReleaseReceipt normalizes proxied and revoked inputs to INVALID_RELEASE_ATTESTATION and snapshots binding once', () => {
    expect(() =>
      encodeOfflineReleaseReceipt({
        canonicalRelease: '{"test":true}',
        evidence: { ...evidence, ed25519: new Proxy(edSig, {}) },
      }),
    ).toThrow('INVALID_RELEASE_ATTESTATION');

    const revoked = Proxy.revocable({ canonicalRelease: '{"test":true}', evidence }, {});
    revoked.revoke();
    expect(() => encodeOfflineReleaseReceipt(revoked.proxy as never)).toThrow(
      'INVALID_RELEASE_ATTESTATION',
    );

    let bindingGetCalls = 0;
    const proxiedBinding = new Proxy(
      { ...binding },
      {
        get(target, prop, receiver) {
          bindingGetCalls += 1;
          if (prop === 'keyEpoch') return 999;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const receipt = encodeOfflineReleaseReceipt({
      canonicalRelease: '{"test":true}',
      evidence: { ...evidence, binding: proxiedBinding },
    });
    expect(bindingGetCalls).toBe(0);
    expect(receipt.evidence.binding.keyEpoch).toBe(1);
  });
});
