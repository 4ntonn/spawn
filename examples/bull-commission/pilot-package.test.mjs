import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectPilotPackage } from './pilot-package.mjs';

const cli = fileURLToPath(new URL('./pilot-package.mjs', import.meta.url));
const template = JSON.parse(await readFile(new URL('./pilot-package.template.json', import.meta.url), 'utf8'));
const listing = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('./engineering-review.mjs', import.meta.url)), 'listing']));
const NOW = 1_000;
const PRIVATE = 'PRIVATE_PILOT_DATA_NOT_FOR_PREVIEW';
const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const encoded = value => Buffer.from(JSON.stringify(value) + '\n');

async function fixture(t, { count = 1, events = [], disclose = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'spawn-bull-pilot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'evidence'));
  const manifestPath = join(directory, 'pilot.json');
  const manifest = structuredClone(template);
  manifest.evidence_kind = 'synthetic';
  manifest.source = { repository: 'https://github.com/Spawn-Backrooms/spawn', commit: '1'.repeat(40), tree: '2'.repeat(40), build_evidence: 'build' };
  const add = async (ref, kind, data) => {
    const bytes = Buffer.isBuffer(data) ? data : encoded(data);
    await writeFile(join(directory, 'evidence', ref + '.json'), bytes);
    manifest.evidence[ref] = { path: 'evidence/' + ref + '.json', sha256: sha256(bytes), kind };
    return ref;
  };
  const save = () => writeFile(manifestPath, encoded(manifest));
  const inspect = async () => { await save(); return inspectPilotPackage(manifestPath, { now: NOW }); };
  const change = async (ref, changes) => {
    const entry = manifest.evidence[ref];
    const record = JSON.parse(await readFile(join(directory, entry.path), 'utf8'));
    return add(ref, entry.kind, { ...record, ...changes });
  };
  await add('build', 'build', { example_only: true, private: PRIVATE });
  manifest.journeys = [];
  for (let index = 0; index < count; index++) {
    const journey = structuredClone(template.journeys[index % 2]);
    const suffix = String(index);
    journey.original_order_ref = PRIVATE + '-original-' + suffix;
    journey.service = {
      service_id: listing.service_id, revision: listing.revision,
      listing_evidence: await add('listing-' + suffix, 'listing', listing),
      verifier_evidence: await add('verifier-' + suffix, 'verifier', { private: PRIVATE, example_only: true }),
      qualification_evidence: await add('qualification-' + suffix, 'service_qualification', { private: PRIVATE, example_only: true }),
    };
    journey.terms_evidence = await add('terms-' + suffix, 'terms', { private: PRIVATE, example_only: true,
      original: journey.original_order_ref, commercial: { ref: PRIVATE + '-referral-address' } });
    journey.selected_input_evidence = await add('input-' + suffix, 'input', { private: PRIVATE, example_only: true });
    for (const role of ['buyer', 'provider', 'arbiter']) {
      journey.participants[role] = {
        operator_ref: PRIVATE + '-' + role,
        identity_evidence: await add(role + '-identity-' + suffix, 'identity', { private: PRIVATE, role, example_only: true }),
        installation_evidence: await add(role + '-installation-' + suffix, 'installation', { private: PRIVATE, role, installation: suffix }),
      };
    }
    journey.independence_evidence = await add('independence-' + suffix, 'independence', { private: PRIVATE, claim_only: true });
    journey.venue = { principal_custodian: 'bull', bull_role: 'sole_principal', related_original_order_ref: null,
      decision_evidence: await add('venue-' + suffix, 'venue_decision', { private: PRIVATE, claim_only: true }) };
    manifest.journeys.push(journey);
  }
  const initial = await inspect();
  for (let index = 0; index < count; index++) {
    const journey = manifest.journeys[index];
    const scope = initial.journeys[index].scope_digest;
    for (const role of ['buyer', 'provider', 'arbiter']) {
      journey.consent_evidence.push(await add(role + '-consent-' + index, 'consent', {
        schema_version: 'spawn.bull-pilot-consent-record.v1', evidence_kind: 'synthetic', purpose: 'participate',
        operator_ref: journey.participants[role].operator_ref, subject_digest: scope,
        issued_at_ms: 500, expires_at_ms: 1_500, decision: 'approved',
      }));
    }
    for (const event of events) {
      const receipt = await add(event + '-receipt-' + index, 'receipt', { private: PRIVATE, example_only: true, event, index });
      journey.records.push(await add(event + '-observation-' + index, 'observation', {
        schema_version: 'spawn.bull-pilot-observation.v1', evidence_kind: 'synthetic', journey_digest: scope,
        original_order_ref: journey.original_order_ref, event, receipt_ref: PRIVATE + '-' + event + '-' + index,
        receipt_evidence: receipt, receipt_digest: manifest.evidence[receipt].sha256, observed_at_ms: 750,
      }));
    }
  }
  if (disclose) {
    manifest.disclosure.selected_evidence = ['qualification-0'];
    manifest.disclosure.proposed_publication_target = PRIVATE + '-proposed-publication-target';
    manifest.disclosure.proposed_claims_evidence = await add('claims', 'public_claims', { draft: PRIVATE, example_only: true });
    manifest.disclosure.partner = { operator_ref: PRIVATE + '-partner', identity_evidence: await add('partner-identity', 'identity', { private: PRIVATE }) };
    const report = await inspect();
    for (const role of ['buyer', 'provider', 'arbiter', 'partner']) {
      manifest.disclosure.consent_evidence.push(await add(role + '-disclosure', 'consent', {
        schema_version: 'spawn.bull-pilot-consent-record.v1', evidence_kind: 'synthetic',
        purpose: role === 'partner' ? 'partner_claim' : 'publish_case_study', operator_ref: PRIVATE + '-' + role,
        subject_digest: report.disclosure.scope_digest, issued_at_ms: 500, expires_at_ms: 1_500, decision: 'approved',
      }));
    }
  }
  await save();
  return { directory, manifestPath, manifest, save, inspect, add, change };
}

test('whitespace-only or padded opaque references are not present identities', async t => {
  const data = await fixture(t);
  for (const value of ['   ', ' padded-repository ']) {
    data.manifest.source.repository = value;
    await assert.rejects(data.inspect(), /invalid_manifest/);
  }
});

test('the shipped template leaves all live identities, agreements and outcomes absent', () => {
  const printed = JSON.parse(execFileSync(process.execPath, [cli, 'template']));
  assert.deepEqual(printed, template);
  assert.equal(printed.evidence_kind, 'readiness');
  assert.deepEqual(printed.evidence, {});
  assert.deepEqual(printed.journeys.map(journey => journey.direction), ['external_buyer', 'reverse_hire']);
  for (const journey of printed.journeys) {
    assert.equal(journey.original_order_ref, null);
    for (const participant of Object.values(journey.participants)) assert.equal(participant.operator_ref, null);
    assert.deepEqual(journey.consent_evidence, []);
    assert.deepEqual(journey.records, []);
  }
});

test('the actual CLI checks the empty template without claiming readiness or approval', () => {
  const path = fileURLToPath(new URL('./pilot-package.template.json', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [cli, 'check', path, '--at-ms', String(NOW)]));
  assert.equal(report.status, 'incomplete_unverified');
  assert.equal(report.indexed_files, 0);
  assert(report.journeys[0].record_gaps.includes('buyer_operator_ref_missing'));
  assert(report.journeys[0].record_gaps.includes('independence_record_missing'));
  assert(Object.values(report.authority).every(value => value === false));
  assert(Object.values(report.verified_metrics).every(value => value === null));
});

test('a complete synthetic preparation remains unauthenticated and performs no financial acceptance', async t => {
  const data = await fixture(t);
  const report = await data.inspect();
  assert.equal(report.status, 'preparation_records_complete_unverified');
  assert.equal(report.declared_evidence_kind, 'synthetic');
  assert.equal(report.byte_integrity, 'all_indexed_bytes_match');
  assert.deepEqual(report.journeys[0].record_gaps, []);
  assert.equal(report.reported_metrics.reviewed_paid_orders, 0);
  assert(Object.values(report.authority).every(value => value === false));
  assert(Object.values(report.verified_metrics).every(value => value === null));
});

test('check and public-preview are reproducible, bounded and omit private file content and identifiers', async t => {
  const data = await fixture(t, { events: ['funded', 'reviewed_delivery', 'released'], disclose: true });
  for (const operation of ['check', 'public-preview']) {
    const args = [cli, operation, data.manifestPath, '--at-ms', String(NOW)];
    const first = execFileSync(process.execPath, args);
    const second = execFileSync(process.execPath, args);
    assert.deepEqual(first, second);
    assert(first.length < 16_384);
    const text = first.toString();
    for (const secret of [PRIVATE, data.directory, 'evidence/', listing.service_id]) assert(!text.includes(secret));
    const report = JSON.parse(text);
    assert.equal(report.authority.publication_authorized, false);
    assert.deepEqual(report.disclosure.record_gaps, []);
    assert.equal(report.verified_metrics.settled_orders, null);
  }
});

test('exact source, build, terms, input and participant changes invalidate previous consent scopes', async t => {
  for (const target of ['commit', 'build', 'terms', 'input', 'participant']) {
    await t.test(target, async t => {
      const data = await fixture(t);
      if (target === 'commit') data.manifest.source.commit = '3'.repeat(40);
      if (target === 'build') await data.add('build', 'build', { changed: true });
      if (target === 'terms') await data.add('terms-0', 'terms', { changed: true });
      if (target === 'input') await data.add('input-0', 'input', { changed: true });
      if (target === 'participant') data.manifest.journeys[0].participants.buyer.operator_ref = 'different-operator';
      const report = await data.inspect();
      assert.equal(report.status, 'incomplete_unverified');
      assert(report.journeys[0].record_gaps.includes('consent_scope_mismatch'));
    });
  }
});

test('changed bytes and changed service declarations are refused before producing a report', async t => {
  const data = await fixture(t);
  await writeFile(join(data.directory, data.manifest.evidence['terms-0'].path), 'tampered');
  await assert.rejects(data.inspect(), /evidence_digest_mismatch/);
  await data.add('terms-0', 'terms', { restored: true });
  data.manifest.journeys[0].service.revision++;
  await assert.rejects(data.inspect(), /service_listing_mismatch/);
});

test('wrong, expired, future, withheld and revoked participation records keep the package incomplete', async t => {
  const changes = [
    [{ purpose: 'publish_case_study' }, 'consent_wrong_purpose'],
    [{ operator_ref: 'unrelated-operator' }, 'consent_wrong_operator'],
    [{ subject_digest: 'sha256:' + '0'.repeat(64) }, 'consent_scope_mismatch'],
    [{ expires_at_ms: NOW }, 'consent_not_current'],
    [{ issued_at_ms: NOW + 1 }, 'consent_not_current'],
    [{ decision: 'withheld' }, 'consent_not_approved'],
    [{ decision: 'revoked' }, 'consent_not_approved'],
  ];
  for (const [mutation, reason] of changes) {
    await t.test(JSON.stringify(mutation), async t => {
      const data = await fixture(t);
      await data.change('buyer-consent-0', mutation);
      const report = await data.inspect();
      assert.equal(report.status, 'incomplete_unverified');
      assert(report.journeys[0].record_gaps.includes(reason));
      assert(report.journeys[0].record_gaps.includes('consent_missing'));
      assert.equal(report.authority.consent_verified, false);
    });
  }
});

test('distinct supplied identifiers do not establish independence and overlapping operators remain incomplete', async t => {
  const data = await fixture(t);
  data.manifest.journeys[0].independence_evidence = null;
  let report = await data.inspect();
  assert(report.journeys[0].record_gaps.includes('independence_record_missing'));
  assert.equal(report.authority.independence_verified, false);
  data.manifest.journeys[0].participants.arbiter.operator_ref = data.manifest.journeys[0].participants.provider.operator_ref;
  report = await data.inspect();
  assert(report.journeys[0].record_gaps.includes('participant_operators_overlap'));
});

test('marketplace custody cannot also make Bull the principal for the same original', async t => {
  const data = await fixture(t);
  data.manifest.journeys[0].venue.principal_custodian = 'marketplace';
  let report = await data.inspect();
  assert(report.journeys[0].record_gaps.includes('venue_double_principal'));
  data.manifest.journeys[0].venue.bull_role = 'substitution';
  data.manifest.journeys[0].venue.decision_evidence = null;
  report = await data.inspect();
  assert(report.journeys[0].record_gaps.includes('venue_decision_missing'));
  data.manifest.journeys[0].venue.bull_role = 'separate_order';
  data.manifest.journeys[0].venue.related_original_order_ref = data.manifest.journeys[0].original_order_ref;
  report = await data.inspect();
  assert(report.journeys[0].record_gaps.includes('venue_separate_original_missing'));
  assert.equal(report.authority.financial_acceptance_verified, false);
});

test('external buying and reverse hiring cannot reuse one original', async t => {
  const data = await fixture(t, { count: 2 });
  data.manifest.journeys[1].original_order_ref = data.manifest.journeys[0].original_order_ref;
  await assert.rejects(data.inspect(), /duplicate_original_order/);
});

test('duplicate receipts and repeated observations cannot inflate reported purchases', async t => {
  const data = await fixture(t, { events: ['funded', 'reviewed_delivery', 'released'] });
  data.manifest.journeys[0].records.push('released-observation-0', 'released-observation-0');
  const original = JSON.parse(await readFile(join(data.directory, data.manifest.evidence['released-observation-0'].path)));
  data.manifest.journeys[0].records.push(await data.add('released-replay', 'observation', { ...original, receipt_ref: 'different-label-same-bytes' }));
  const report = await data.inspect();
  assert.equal(report.reported_metrics.observations.released, 1);
  assert.equal(report.reported_metrics.duplicate_observations_ignored, 3);
  assert.equal(report.reported_metrics.reviewed_paid_orders, 1);
  assert.equal(report.reported_metrics.repeat_purchases, 0);
});

test('a receipt identifier cannot be relabeled with different bytes or moved to another original', async t => {
  const data = await fixture(t, { count: 2, events: ['released'] });
  const first = JSON.parse(await readFile(join(data.directory, data.manifest.evidence['released-observation-0'].path)));
  await data.change('released-observation-1', { receipt_ref: first.receipt_ref });
  await assert.rejects(data.inspect(), /receipt_reused_across_orders_or_events/);
  await data.change('released-observation-1', { receipt_ref: 'new-ref', receipt_evidence: first.receipt_evidence, receipt_digest: first.receipt_digest });
  await assert.rejects(data.inspect(), /receipt_reused_across_orders_or_events/);
});

test('a new receipt body cannot inflate one original by retaining its old receipt identifier', async t => {
  const data = await fixture(t, { events: ['released'] });
  const first = JSON.parse(await readFile(join(data.directory, data.manifest.evidence['released-observation-0'].path)));
  const receipt = await data.add('changed-receipt', 'receipt', { changed: PRIVATE });
  data.manifest.journeys[0].records.push(await data.add('changed-observation', 'observation', {
    ...first, receipt_evidence: receipt, receipt_digest: data.manifest.evidence[receipt].sha256,
  }));
  await assert.rejects(data.inspect(), /receipt_reused_across_orders_or_events/);
});

test('observation bindings reject changed terms, originals, receipt digests and provenance', async t => {
  for (const [mutation, reason] of [
    [{ original_order_ref: 'another-order' }, 'observation_scope_mismatch'],
    [{ journey_digest: 'sha256:' + '0'.repeat(64) }, 'observation_scope_mismatch'],
    [{ receipt_digest: 'sha256:' + '0'.repeat(64) }, 'receipt_digest_mismatch'],
    [{ evidence_kind: 'live_recording' }, 'observation_provenance_mismatch'],
  ]) {
    await t.test(reason + JSON.stringify(mutation), async t => {
      const data = await fixture(t, { events: ['funded'] });
      await data.change('funded-observation-0', mutation);
      await assert.rejects(data.inspect(), new RegExp(reason));
    });
  }
});

test('quotes and a referral field do not become payments, attribution or repeat purchases', async t => {
  const data = await fixture(t, { events: ['inquiry', 'quote'] });
  const report = await data.inspect();
  assert.equal(report.reported_metrics.observations.quote, 1);
  assert.equal(report.reported_metrics.observations.funded, 0);
  assert.equal(report.reported_metrics.observations.referral_attribution, 0);
  assert.equal(report.reported_metrics.observations.referral_paid, 0);
  assert.equal(report.reported_metrics.reviewed_paid_orders, 0);
  assert.equal(report.reported_metrics.repeat_purchases, 0);
  assert.equal(report.verified_metrics.funded_orders, null);
});

test('two distinct supplied paid and reviewed orders produce only a reported repeat measurement', async t => {
  const data = await fixture(t, { count: 2, events: ['funded', 'reviewed_delivery', 'released'] });
  const report = await data.inspect();
  assert.equal(report.reported_metrics.originals, 2);
  assert.equal(report.reported_metrics.reviewed_paid_orders, 2);
  assert.equal(report.reported_metrics.repeat_purchases, 1);
  assert.equal(report.verified_metrics.repeat_purchases, null);
  assert.equal(report.authority.financial_acceptance_verified, false);
});

test('conflicting terminal outcomes and a referral payment without attribution remain visible', async t => {
  const data = await fixture(t, { events: ['funded', 'reviewed_delivery', 'released', 'refunded', 'referral_paid'] });
  const report = await data.inspect();
  assert(report.journeys[0].record_gaps.includes('reported_terminal_outcomes_conflict'));
  assert(report.journeys[0].record_gaps.includes('referral_attribution_record_missing'));
  assert.equal(report.reported_metrics.reviewed_paid_orders, 0);
  assert.equal(report.reported_metrics.observations.referral_paid, 1);
});

test('publication and partner claims need separate exact-purpose records even when participation is present', async t => {
  const data = await fixture(t, { disclose: true });
  await data.change('partner-disclosure', { purpose: 'publish_case_study' });
  let report = await data.inspect();
  assert(report.disclosure.record_gaps.includes('consent_missing'));
  await data.change('partner-disclosure', { purpose: 'partner_claim' });
  await data.add('claims', 'public_claims', { changed_claim: PRIVATE });
  report = await data.inspect();
  assert(report.disclosure.record_gaps.includes('consent_scope_mismatch'));
  assert.equal(report.authority.publication_authorized, false);
});

test('a different publication destination requires a fresh disclosure scope', async t => {
  const data = await fixture(t, { disclose: true });
  data.manifest.disclosure.proposed_publication_target = 'different-publication-destination';
  let report = await data.inspect();
  assert(report.disclosure.record_gaps.includes('consent_scope_mismatch'));
  data.manifest.disclosure.proposed_publication_target = null;
  report = await data.inspect();
  assert(report.disclosure.record_gaps.includes('publication_target_missing'));
});

test('later public outcome metrics require new disclosure consent while participation scope stays stable', async t => {
  const data = await fixture(t, { disclose: true });
  const before = await data.inspect();
  assert.equal(before.reported_metrics.reviewed_paid_orders, 0);
  assert.deepEqual(before.disclosure.record_gaps, []);
  const journey = data.manifest.journeys[0];
  for (const event of ['funded', 'reviewed_delivery', 'released']) {
    const receipt = await data.add(event + '-late-receipt', 'receipt', { private: PRIVATE, example_only: true, event });
    journey.records.push(await data.add(event + '-late-observation', 'observation', {
      schema_version: 'spawn.bull-pilot-observation.v1', evidence_kind: 'synthetic',
      journey_digest: before.journeys[0].scope_digest, original_order_ref: journey.original_order_ref,
      event, receipt_ref: PRIVATE + '-' + event + '-late', receipt_evidence: receipt,
      receipt_digest: data.manifest.evidence[receipt].sha256, observed_at_ms: 750,
    }));
  }
  const after = await data.inspect();
  assert.equal(after.reported_metrics.reviewed_paid_orders, 1);
  assert.equal(after.journeys[0].scope_digest, before.journeys[0].scope_digest);
  assert.equal(after.package_scope_digest, before.package_scope_digest);
  assert.deepEqual(after.journeys[0].record_gaps, []);
  assert.notEqual(after.disclosure.scope_digest, before.disclosure.scope_digest);
  assert(after.disclosure.record_gaps.includes('consent_scope_mismatch'));
  const preview = JSON.parse(execFileSync(process.execPath, [cli, 'public-preview', data.manifestPath, '--at-ms', String(NOW)]));
  assert.equal(preview.reported_metrics.reviewed_paid_orders, 1);
  assert.equal(preview.status, 'incomplete_unverified');
  assert(preview.disclosure.record_gaps.includes('consent_scope_mismatch'));
  assert.equal(preview.authority.publication_authorized, false);
  await data.add('released-late-receipt', 'receipt', { changed_supporting_receipt: PRIVATE });
  await data.change('released-late-observation', { receipt_digest: data.manifest.evidence['released-late-receipt'].sha256 });
  const changedReceipt = await data.inspect();
  assert.deepEqual(changedReceipt.reported_metrics, after.reported_metrics);
  assert.notEqual(changedReceipt.disclosure.scope_digest, after.disclosure.scope_digest);
  assert.equal(changedReceipt.journeys[0].scope_digest, before.journeys[0].scope_digest);
});

test('unexpected private fields fail closed and the CLI error does not echo input or paths', async t => {
  const data = await fixture(t);
  data.manifest.private_credentials = PRIVATE;
  await data.save();
  const result = spawnSync(process.execPath, [cli, 'check', data.manifestPath], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'invalid_manifest');
  assert(!result.stderr.includes(PRIVATE));
  assert(!result.stderr.includes(data.directory));
});

test('evidence cannot traverse directories or follow leaf or parent symlinks', async t => {
  const data = await fixture(t);
  const entry = data.manifest.evidence.build;
  entry.path = '../outside.json';
  await assert.rejects(data.inspect(), /evidence_path_not_relative/);
  await symlink(join(data.directory, 'evidence', 'build.json'), join(data.directory, 'leaf.json'));
  entry.path = 'leaf.json';
  await assert.rejects(data.inspect(), /file_not_regular/);
  await symlink(join(data.directory, 'evidence'), join(data.directory, 'parent'));
  entry.path = 'parent/build.json';
  await assert.rejects(data.inspect(), /evidence_parent_not_directory/);
});

test('oversized evidence, malformed JSON and invalid UTF-8 cannot produce a preview', async t => {
  const data = await fixture(t);
  await data.add('build', 'build', Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(data.inspect(), /capture_too_large/);
  await data.add('build', 'build', { restored: true });
  await data.add('buyer-consent-0', 'consent', Buffer.from('{'));
  await assert.rejects(data.inspect(), /invalid_json/);
  await data.add('buyer-consent-0', 'consent', Buffer.from([0xff]));
  await assert.rejects(data.inspect(), /invalid_json/);
});

test('one evidence file cannot be indexed under two refs', async t => {
  const data = await fixture(t);
  data.manifest.evidence['input-copy'] = { ...data.manifest.evidence['input-0'], kind: 'terms' };
  await assert.rejects(data.inspect(), /duplicate_evidence_path/);
  // A hard link is the same file under a second path string, so the
  // path-string check alone lets one artifact satisfy two evidence roles.
  await link(join(data.directory, 'evidence', 'input-0.json'),
    join(data.directory, 'evidence', 'input-alias.json'));
  data.manifest.evidence['input-copy'] = {
    ...data.manifest.evidence['input-0'], path: 'evidence/input-alias.json', kind: 'terms',
  };
  await assert.rejects(data.inspect(), /duplicate_evidence_path/);
});

test('bidi, zero-width and lone-surrogate opaque references are refused', async t => {
  const data = await fixture(t);
  for (const value of ['repo\u202eevil', 'repo\u200bevil', 'repo\ud800evil', 'repo\u0085evil',
        'repo\u200eevil', 'repo\u061cevil', 'repo\u2061evil', 'repo\u00adevil', 'repo\ufff9evil',
        'repo\u{e0041}evil', '\u2800', '\u3164']) {
    data.manifest.source.repository = value;
    await assert.rejects(data.inspect(), /invalid_manifest/, JSON.stringify(value));
  }
});

test('blank-rendering-only opaque references are refused', async t => {
  const data = await fixture(t);
  for (const value of ['\u200d', '\u200c', '\u00ad', '\ufe0f', '\u2800', '\u115f', '\u1160', '\u3164', '\uffa0']) {
    data.manifest.source.repository = value;
    await assert.rejects(data.inspect(), /invalid_manifest/, JSON.stringify(value));
  }
  // A joiner inside visible text stays valid: the report is produced
  // (with consent gaps, since the scope changed), not refused.
  data.manifest.source.repository = 'repo\u200dname';
  const report = await data.inspect();
  assert.equal(report.schema_version, 'spawn.bull-pilot-package-report.v1');
});

test('a pilot manifest with duplicate JSON keys is refused', async t => {
  const data = await fixture(t);
  const raw = encoded(data.manifest).toString().replace(
    '"evidence_kind":"synthetic"', '"evidence_kind":"live_recording","evidence_kind":"synthetic"');
  await writeFile(data.manifestPath, raw);
  await assert.rejects(inspectPilotPackage(data.manifestPath, { now: NOW }), /invalid_json/);
});
