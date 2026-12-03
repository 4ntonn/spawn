import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { dualReleaseForkAuthorizer, verifyDualRelease } from '../src/backroom-privacy/knowledge-release-verify.ts';

assert.equal(process.argv.length, 3, 'Pass the built Rings backrooms package directory');
const pkg = resolve(process.argv[2]);
const rings = await import(pathToFileURL(resolve(pkg, 'dist/client/index.js')).href);
const fixture = JSON.parse(readFileSync(resolve(pkg, 'tests/fixtures/knowledge-release-dual-v1.json'), 'utf8'));
const binary = name => Buffer.from(fixture[name], 'base64');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const expectedBinding = {
  issuerId: 'example-issuer', installationId: null, keyEpoch: 1,
  ed25519KeyId: 'room-ed-1', mlDsa65KeyId: 'room-pq-1',
};

test('Core and Rings verify an independently signed release for the designated source and destination', async () => {
  // These pins belong only to this public fixture. Real keys come from the
  // receiving host's authenticated policy, separate from the delivered packet.
  const trusted = { binding: expectedBinding, ed25519PublicKey: binary('ed25519PublicKey'), mlDsa65PublicKey: binary('mlDsa65PublicKey') };
  assert.equal(digest(trusted.ed25519PublicKey), '69c30011a09c1870524aee35f194c7d672654048908fff9ec808b4954a84270d');
  assert.equal(digest(trusted.mlDsa65PublicKey), '567de2cc75adbb042f4d6d3cabe753fdc6b79f0c551c4ea27c77b277a5691aa5');
  const canonical = fixture.canonicalRelease;
  const release = rings.decodeCanonicalKnowledgeReleaseSelection(canonical);
  const evidence = { profile: fixture.profile, binding: fixture.binding, ed25519: binary('ed25519'), mlDsa65: binary('mlDsa65') };
  const expected = {
    source: { ownerId: 'example-issuer', projectId: 'example-origin', roomId: 'a'.repeat(64) },
    recipient: { ownerId: 'example-recipient', projectId: 'example-destination', audienceId: 'example-audience' },
    purpose: 'evaluate', releaseId: 'example-release-1',
    manifestSha256: 'de068f125e7cfcd9e98b18149c45dd91de8dc3e424548eb5918f42f7f08320fc',
  };
  const envelope = { canonicalRelease: canonical, evidence };
  const authorizedKeys = { ...trusted, source: expected.source };
  const verified = await rings.verifyAttestedKnowledgeRelease(envelope, expected, authorizedKeys, verifyDualRelease);
  assert.deepEqual(verified, release);
  const wrongScope = { ...expected, recipient: { ...expected.recipient, projectId: 'another-project' } };
  await assert.rejects(rings.verifyAttestedKnowledgeRelease(envelope, wrongScope, authorizedKeys, verifyDualRelease));

  const request = { releaseId: release.releaseId, manifestSha256: digest(canonical) };
  const gate = dualReleaseForkAuthorizer(rings, async () => ({ state: 'current', fence: 'test-fence', source: expected.source, trustedBinding: trusted, evidence }));
  assert.deepEqual(await gate(expected.recipient, request, canonical), { state: 'current', fence: 'test-fence' });
  assert.deepEqual(await gate(expected.recipient, request, canonical.replace('example-destination', 'another-destination')), { state: 'refused' });
});
