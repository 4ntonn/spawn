import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeOfflineReleaseReceipt, verifyOfflineKnowledgeRelease } from '../src/backroom-privacy/knowledge-release-offline.ts';

assert.equal(process.argv.length, 3, 'Pass the built Rings backrooms package directory');
const pkg = resolve(process.argv[2]);
const importRings = name => import(pathToFileURL(join(pkg, 'dist/client', name)).href);
const rings = await importRings('knowledge-release-attestation.js');
const { decodeCanonicalKnowledgeReleaseSelection } = await importRings('knowledge.js');
const cli = fileURLToPath(new URL('../../workbench/verify-knowledge-release.mjs', import.meta.url));
const fixtures = new URL('../../tests/fixtures/knowledge-release-offline-v1/', import.meta.url);
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const receipt = readJson(new URL('release.json', fixtures));
const policy = readJson(new URL('receiver-policy.json', fixtures));
const hash = value => createHash('sha256').update(value).digest('hex');

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'release-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cliArgs = ['--rings', pkg, '--release', 'release.json', '--trust', 'policy.json'];

function invoke(dir, args) {
  const child = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return child;
}

function runCli(dir, packet = receipt, trust = policy) {
  writeFileSync(join(dir, 'release.json'), JSON.stringify(packet));
  writeFileSync(join(dir, 'policy.json'), JSON.stringify(trust));
  const child = invoke(dir, cliArgs);
  return { code: child.status, result: JSON.parse(child.stdout) };
}

test('an external receiver verifies the independently signed Rings vector, including after the release expires', async () => {
  const upstream = readJson(join(pkg, 'tests/fixtures/knowledge-release-dual-v1.json'));
  assert.equal(receipt.canonicalRelease, upstream.canonicalRelease);
  assert.equal(hash(receipt.canonicalRelease), policy.expected.manifestSha256);
  for (const name of ['ed25519', 'mlDsa65']) assert.equal(receipt.evidence[name], upstream[name]);
  assert.equal(hash(Buffer.from(policy.trustedKeys.ed25519PublicKey, 'base64')), '69c30011a09c1870524aee35f194c7d672654048908fff9ec808b4954a84270d');
  assert.equal(hash(Buffer.from(policy.trustedKeys.mlDsa65PublicKey, 'base64')), '567de2cc75adbb042f4d6d3cabe753fdc6b79f0c551c4ea27c77b277a5691aa5');

  const release = decodeCanonicalKnowledgeReleaseSelection(receipt.canonicalRelease);
  const checkedAtMs = Number(release.expiresAt) + 1;
  const result = await verifyOfflineKnowledgeRelease(rings, receipt, policy, checkedAtMs);
  assert.deepEqual(result, {
    ok: true, verifier: policy.verifier, profile: receipt.evidence.profile,
    releaseId: policy.expected.releaseId, manifestSha256: policy.expected.manifestSha256,
    keyEpoch: 1, policyEpoch: 1, observedAtMs: policy.observedAtMs, checkedAtMs,
    trustAgeMs: checkedAtMs - policy.observedAtMs, currentReuse: 'requires_live_authority',
    correctionStatus: 'unknown',
  });
});

test('two fresh CLI processes return the same original from an unrelated working directory', t => {
  const dir = workspace(t);
  for (let run = 0; run < 2; run++) {
    const { result, code } = runCli(dir);
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.releaseId, policy.expected.releaseId);
    assert.equal(result.manifestSha256, policy.expected.manifestSha256);
    assert.equal(result.trustAgeMs, result.checkedAtMs - policy.observedAtMs);
    assert.equal(result.currentReuse, 'requires_live_authority');
    assert.equal(result.correctionStatus, 'unknown');
    assert.deepEqual(readdirSync(dir).sort(), ['policy.json', 'release.json']);
  }
});

test('the CLI requires both signatures, matching scope, exact versions and independently supplied keys', t => {
  const dir = workspace(t);
  const newPublic = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const cases = [
    ['missing Ed25519', (r) => { delete r.evidence.ed25519; }, 'invalid_evidence'],
    ['missing ML-DSA', (r) => { delete r.evidence.mlDsa65; }, 'invalid_evidence'],
    ['sender-supplied trust', (r, p) => { r.trustedKeys = p.trustedKeys; }, 'invalid_receipt'],
    ['sender-supplied status', r => { r.correctionStatus = 'current'; }, 'invalid_receipt'],
    ['future policy observation', (_r, p) => { p.observedAtMs = Date.now() + 86_400_000; }, 'invalid_policy'],
    ['noncanonical Ed25519 base64', r => {
      // Change only unused padding bits. Both spellings decode to the same signature.
      const signature = r.evidence.ed25519;
      r.evidence.ed25519 = signature.replace(/Q==$/, 'R==');
      assert.notEqual(r.evidence.ed25519, signature);
      assert.deepEqual(Buffer.from(r.evidence.ed25519, 'base64'), Buffer.from(signature, 'base64'));
    }, 'invalid_evidence'],
    ['different Ed25519 key', (_r, p) => { p.trustedKeys.ed25519PublicKey = newPublic; }, 'signature_refused'],
    ['changed ML-DSA signature', (r) => {
      const bytes = Buffer.from(r.evidence.mlDsa65, 'base64');
      bytes[0] ^= 1;
      r.evidence.mlDsa65 = bytes.toString('base64');
    }, 'signature_refused'],
    ['different recipient', (_r, p) => { p.expected.recipient.projectId = 'unrelated'; }, 'scope_mismatch'],
    ['different source enrollment', (_r, p) => { p.trustedKeys.source.roomId = 'b'.repeat(64); }, 'untrusted_source'],
    ['different signing epoch', (_r, p) => { p.trustedKeys.binding.keyEpoch++; }, 'signature_refused'],
    ['changed selection bytes', r => { r.canonicalRelease = r.canonicalRelease.replace('example-selection-1', 'example-selection-2'); }, 'manifest_mismatch'],
    ['legacy-only evidence', r => { r.evidence.profile = 'ed25519-only'; }, 'unsupported_profile'],
    ['unsupported wrapped proof', r => { r.evidence.profile = 'wrapped-execution-proof'; }, 'unsupported_profile'],
    ['unknown receipt version', r => { r.schema = 'spawn.knowledge-release.receipt.v2'; }, 'unsupported_receipt'],
    ['unknown policy version', (_r, p) => { p.schema = 'spawn.knowledge-release.offline-policy.v2'; }, 'unsupported_policy'],
    ['verifier disagreement', (_r, p) => { p.verifier = 'spawn.knowledge-release.offline-verifier.v2'; }, 'verifier_mismatch'],
  ];
  for (const [label, modify, reason] of cases) {
    const packet = structuredClone(receipt);
    const trust = structuredClone(policy);
    modify(packet, trust);
    const { result, code } = runCli(dir, packet, trust);
    assert.equal(code, 1, label);
    assert.deepEqual(result, { ok: false, verifier: policy.verifier, reason }, label);
  }
});

test('CLI usage and unreadable inputs exit separately from a cryptographic refusal', t => {
  const dir = workspace(t);
  const packetFile = join(dir, 'release.json');
  writeFileSync(join(dir, 'policy.json'), JSON.stringify(policy));
  const setupFailure = args => {
    const child = invoke(dir, args);
    assert.equal(child.status, 2);
    assert.equal(child.stdout, '');
    assert.ok(child.stderr.trim());
  };
  writeFileSync(packetFile, '{');
  setupFailure(cliArgs);
  // This would be a valid JSON string if malformed UTF-8 were silently replaced.
  writeFileSync(packetFile, Buffer.from([0x22, 0xc0, 0x80, 0x22]));
  setupFailure(cliArgs);
  writeFileSync(packetFile, JSON.stringify(receipt).padEnd(512 * 1024 + 1, ' '));
  setupFailure(cliArgs);
  writeFileSync(packetFile, JSON.stringify(receipt));
  setupFailure(['--rings', pkg, '--release', 'release.json']);
  setupFailure([...cliArgs, '--trust', 'policy.json']);
  setupFailure(['--rings', 'missing-package', '--release', 'release.json', '--trust', 'policy.json']);
});

test('an offline recipient can distinguish two signed work-preference revisions with the same release ID', async t => {
  const dir = workspace(t);
  const fixture = name => import(pathToFileURL(join(pkg, 'dist/tests/fixtures', name)).href);
  const { deliveryFixtureCustody } = await fixture('knowledge-delivery.js');
  const { preferenceDeliveryFixture } = await fixture('preference-delivery.js');
  const source = policy.expected.source;
  const recipient = { ownerId: 'recipient-owner', projectId: 'recipient-project', audienceId: 'handoff-audience' };
  const custody = await deliveryFixtureCustody(source);
  const first = await preferenceDeliveryFixture({ custody, text: 'Prefer a written handoff.' });
  const second = await preferenceDeliveryFixture({ custody, text: 'Put open decisions first.', previousRevision: first.revisionRef });
  const original = encodeOfflineReleaseReceipt(first.attested);
  const revised = encodeOfflineReleaseReceipt(second.attested);
  assert.equal(first.release.releaseId, second.release.releaseId);
  assert.notEqual(first.revisionRef.binding.digest, second.revisionRef.binding.digest);
  assert.ok(!JSON.stringify(original).includes(first.text));
  assert.ok(!JSON.stringify(revised).includes(second.text));

  // Model a receiver that already enrolled this source and retained the exact selection it requested.
  const { encodeKnowledgeReleaseSelection } = await importRings('knowledge.js');
  const { binding, ed25519PublicKey, mlDsa65PublicKey } = custody.trustedKeys;
  const trust = { ...policy, observedAtMs: Date.now(),
    trustedKeys: { source, binding, ed25519PublicKey: Buffer.from(ed25519PublicKey).toString('base64'),
      mlDsa65PublicKey: Buffer.from(mlDsa65PublicKey).toString('base64') },
    expected: { source, recipient, purpose: 'retrieve', releaseId: 'release-retrieve-preference-1',
      manifestSha256: hash(encodeKnowledgeReleaseSelection(first.release)) },
  };
  assert.equal(runCli(dir, original, trust).code, 0);
  assert.equal(runCli(dir, revised, trust).result.reason, 'manifest_mismatch');

  const next = { ...trust, policyEpoch: trust.policyEpoch + 1, expected: {
    ...trust.expected, manifestSha256: hash(encodeKnowledgeReleaseSelection(second.release)),
  } };
  const accepted = runCli(dir, revised, next);
  assert.equal(accepted.code, 0);
  assert.equal(accepted.result.manifestSha256, next.expected.manifestSha256);
  assert.equal(accepted.result.currentReuse, 'requires_live_authority');
});
