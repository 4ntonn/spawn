import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  DUAL_RELEASE_PROFILE, dualReleaseSigningBytes, verifyDualRelease, dualReleaseForkAuthorizer,
  type ReleaseKeyBinding, type DualReleaseEvidence,
} from '../src/backroom-privacy/knowledge-release-verify.ts';

const binding: ReleaseKeyBinding = {
  issuerId: 'room-A', installationId: null, keyEpoch: 1, ed25519KeyId: 'ed-a', mlDsa65KeyId: 'pq-a',
};
const ed = generateKeyPairSync('ed25519');
const pq = generateKeyPairSync('ml-dsa-65');
const trusted = {
  binding,
  ed25519PublicKey: ed.publicKey.export({ format: 'der', type: 'spki' }),
  mlDsa65PublicKey: pq.publicKey.export({ format: 'der', type: 'spki' }),
};
// Small opaque bytes exercise the Core framing. The cross-repository fixture
// uses the real canonical Rings release codec.
const payload = new Uint8Array([0, 9, 255, 0, 128]);
function signed(keys: ReleaseKeyBinding): DualReleaseEvidence {
  const bytes = dualReleaseSigningBytes(payload, keys);
  return { profile: DUAL_RELEASE_PROFILE, binding: keys, ed25519: sign(null, bytes, ed.privateKey), mlDsa65: sign(null, bytes, pq.privateKey) };
}
const evidence = signed(binding);
const verify = (e: unknown, keys = trusted, bytes = payload) =>
  verifyDualRelease({ payload: bytes, evidence: e, trustedBinding: keys });

describe('dual-signed release', () => {
  test('both signatures authenticate the complete profile and unmodified payload', () => {
    const header = '["spawn.knowledge-release.ed25519-ml-dsa-65.v1","room-A",null,1,"ed-a","pq-a"]';
    expect([...dualReleaseSigningBytes(payload, binding)]).toEqual([...new TextEncoder().encode(header), 0, ...payload]);
    expect(verify(evidence)).toEqual({ ok: true });
    expect(verify(evidence, trusted, payload.slice(1))).toEqual({ ok: false, reason: 'invalid_signature' });
    const agent = { ...binding, installationId: 'agent-i' };
    expect(verify(signed(agent), { ...trusted, binding: agent })).toEqual({ ok: true });
    expect(verify(signed(agent), trusted)).toEqual({ ok: false, reason: 'untrusted_binding' });
  });

  test('local binding and both original keys are required', () => {
    for (const changes of [{ issuerId: 'room-B' }, { installationId: 'i1' }, { keyEpoch: 2 }, { ed25519KeyId: 'e2' }, { mlDsa65KeyId: 'p2' }]) {
      const other = { ...binding, ...changes };
      expect(verify(evidence, { ...trusted, binding: other })).toEqual({ ok: false, reason: 'untrusted_binding' });
      expect(verify({ ...evidence, binding: other }, { ...trusted, binding: other })).toEqual({ ok: false, reason: 'invalid_signature' });
    }
    const substitute = generateKeyPairSync('ml-dsa-65').publicKey.export({ type: 'spki', format: 'der' });
    expect(verify(evidence, { ...trusted, mlDsa65PublicKey: substitute })).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(verify(evidence, { ...trusted, mlDsa65PublicKey: trusted.ed25519PublicKey })).toEqual({ ok: false, reason: 'invalid_public_key' });
  });

  test('unknown suite, malformed or missing component, and invalid identifiers refuse', () => {
    expect(verify({ ...evidence, profile: 'legacy' })).toEqual({ ok: false, reason: 'unsupported_profile' });
    for (const algo of ['ed25519', 'mlDsa65'] as const) {
      expect(verify({ ...evidence, [algo]: undefined }).ok).toBe(false);
      expect(verify({ ...evidence, [algo]: evidence[algo].slice(1) }).ok).toBe(false);
      const bad = new Uint8Array(evidence[algo]);
      bad[0] ^= 1;
      expect(verify({ ...evidence, [algo]: bad })).toEqual({ ok: false, reason: 'invalid_signature' });
    }
    for (const change of [{ keyEpoch: 0 }, { keyEpoch: 1.5 }, { issuerId: '' }, { ed25519KeyId: binding.mlDsa65KeyId }]) {
      expect(() => dualReleaseSigningBytes(payload, { ...binding, ...change })).toThrow();
    }
  });

  test('the fork authority requires its local current grant and preserves the returned fence', async () => {
    const scope = { ownerId: 'receiver', projectId: 'project' };
    const req = { releaseId: 'selected', manifestSha256: '1'.repeat(64) };
    const source = { ownerId: 'owner-a', projectId: 'project-a', roomId: 'room-A' };
    type StubRelease = { source: typeof source; bytes: number[] };
    const codec = {
      decodeCanonicalKnowledgeReleaseSelection: (s: string) => JSON.parse(s) as StubRelease,
      knowledgeReleaseSigningBytes: (release: unknown) => new Uint8Array((release as StubRelease).bytes),
    };
    const canonical = JSON.stringify({ source, bytes: [...payload] });
    const receive = dualReleaseForkAuthorizer(codec, async (s, r, c) => {
      expect(s).toEqual(scope);
      expect(r).toEqual(req);
      expect(c).toEqual(canonical);
      return { state: 'current', fence: 'grant-key-epoch-1', source, trustedBinding: trusted, evidence };
    });
    expect(await receive(scope, req, canonical)).toEqual({ state: 'current', fence: 'grant-key-epoch-1' });
    for (const state of ['pending', 'refused'] as const) {
      const gate = dualReleaseForkAuthorizer(codec, async () => ({ state }));
      expect(await gate(scope, req, canonical)).toEqual({ state });
    }
    const checked = dualReleaseForkAuthorizer(codec, async () => ({ state: 'current', fence: 'f', source, trustedBinding: trusted, evidence }));
    expect(await checked(scope, req, 'wrong encoding')).toEqual({ state: 'refused' });
    expect(await checked(scope, req, JSON.stringify({ source, bytes: [1] }))).toEqual({ state: 'refused' });
    expect(await checked(scope, req, canonical.replace('room-A', 'room-B'))).toEqual({ state: 'refused' });
  });
});
