import { isCliEntry } from './cli-entry.mjs';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseManifestJson, readRegularFileBounded, readRegularFileBoundedWithIdentity } from '../../connectors/check-catalog.mjs';

const MANIFEST_BYTES = 256 * 1024;
const FILE_BYTES = 8 * 1024 * 1024;
const TOTAL_BYTES = 32 * 1024 * 1024;
const ROLES = ['buyer', 'provider', 'arbiter'];
const PROVENANCE = ['readiness', 'synthetic', 'live_recording'];
const KINDS = ['build', 'listing', 'verifier', 'service_qualification', 'terms', 'input',
  'identity', 'installation', 'independence', 'venue_decision', 'consent', 'observation', 'receipt', 'public_claims'];
const EVENTS = ['inquiry', 'quote', 'funded', 'reviewed_delivery', 'released', 'refunded',
  'referral_attribution', 'referral_paid'];
const id = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
// Opaque refs are identities compared across records and shown to reviewers:
// bidi/zero-width format characters spoof them, C1 controls corrupt them, and
// a lone surrogate is not a Unicode scalar value another reader can reproduce.
const opaque = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value &&
  value.isWellFormed() && value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800]/gu, "").length > 0 &&
  !/[\x00-\x1f\x7f-\x9f\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u2060-\u2064\ufeff\u202a-\u202e\u2066-\u206f\ufff9-\ufffb\u{13430}-\u{1343f}\u{e0001}\u{e0020}-\u{e007f}]/u.test(value);
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const uint = value => Number.isSafeInteger(value) && value >= 0;
const nullable = (value, predicate) => value === null || predicate(value);
const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) :
  Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' :
    '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
const commitment = value => sha256(canonical(value));

function requireCondition(condition, code) {
  if (!condition) throw new Error(code);
}

function object(value, keys, code = 'invalid_manifest') {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), code);
}

function array(value, limit, predicate, code = 'invalid_manifest') {
  requireCondition(Array.isArray(value) && value.length <= limit && value.every(predicate), code);
}

function json(bytes) {
  try {
    return parseManifestJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('invalid_json');
  }
}

function validateManifest(manifest) {
  object(manifest, ['schema_version', 'evidence_kind', 'source', 'journeys', 'evidence', 'disclosure']);
  requireCondition(manifest.schema_version === 'spawn.bull-pilot-package.v1' &&
    PROVENANCE.includes(manifest.evidence_kind), 'invalid_manifest');
  const source = manifest.source;
  object(source, ['repository', 'commit', 'tree', 'build_evidence']);
  requireCondition(nullable(source.repository, opaque) && nullable(source.commit, value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)) &&
    nullable(source.tree, value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)) && nullable(source.build_evidence, id), 'invalid_manifest');
  array(manifest.journeys, 32, journey => {
    object(journey, ['direction', 'original_order_ref', 'service', 'terms_evidence', 'selected_input_evidence',
      'participants', 'independence_evidence', 'venue', 'consent_evidence', 'records']);
    object(journey.service, ['service_id', 'revision', 'listing_evidence', 'verifier_evidence', 'qualification_evidence']);
    requireCondition(['external_buyer', 'reverse_hire'].includes(journey.direction) && nullable(journey.original_order_ref, opaque) &&
      nullable(journey.service.service_id, opaque) && nullable(journey.service.revision, value => uint(value) && value > 0), 'invalid_manifest');
    for (const value of [journey.service.listing_evidence, journey.service.verifier_evidence, journey.service.qualification_evidence,
      journey.terms_evidence, journey.selected_input_evidence, journey.independence_evidence]) {
      requireCondition(nullable(value, id), 'invalid_manifest');
    }
    object(journey.participants, ROLES);
    for (const role of ROLES) {
      const participant = journey.participants[role];
      object(participant, ['operator_ref', 'identity_evidence', 'installation_evidence']);
      requireCondition(nullable(participant.operator_ref, opaque) && nullable(participant.identity_evidence, id) &&
        nullable(participant.installation_evidence, id), 'invalid_manifest');
    }
    object(journey.venue, ['principal_custodian', 'bull_role', 'related_original_order_ref', 'decision_evidence']);
    requireCondition(['unknown', 'bull', 'marketplace'].includes(journey.venue.principal_custodian) &&
      ['unresolved', 'sole_principal', 'substitution', 'separate_order'].includes(journey.venue.bull_role) &&
      nullable(journey.venue.related_original_order_ref, opaque) && nullable(journey.venue.decision_evidence, id), 'invalid_manifest');
    array(journey.consent_evidence, 16, id);
    array(journey.records, 128, id);
    return true;
  });
  requireCondition(manifest.journeys.length > 0 && manifest.journeys.reduce((n, journey) => n + journey.records.length, 0) <= 256,
    'invalid_manifest');
  requireCondition(manifest.evidence !== null && typeof manifest.evidence === 'object' && !Array.isArray(manifest.evidence) &&
    Object.keys(manifest.evidence).length <= 128, 'invalid_evidence_index');
  const evidencePaths = new Set();
  for (const [key, entry] of Object.entries(manifest.evidence)) {
    object(entry, ['path', 'sha256', 'kind'], 'invalid_evidence_index');
    requireCondition(id(key) && opaque(entry.path) && hash(entry.sha256) && KINDS.includes(entry.kind), 'invalid_evidence_index');
    // One file indexed under two refs (say terms and selected input) lets a
    // single artifact satisfy two distinct evidence roles in the scope.
    requireCondition(!evidencePaths.has(entry.path), 'duplicate_evidence_path');
    evidencePaths.add(entry.path);
  }
  const disclosure = manifest.disclosure;
  object(disclosure, ['selected_evidence', 'proposed_publication_target', 'proposed_claims_evidence', 'partner', 'consent_evidence']);
  object(disclosure.partner, ['operator_ref', 'identity_evidence']);
  requireCondition(nullable(disclosure.proposed_publication_target, opaque) && nullable(disclosure.proposed_claims_evidence, id) && nullable(disclosure.partner.operator_ref, opaque) &&
    nullable(disclosure.partner.identity_evidence, id), 'invalid_manifest');
  array(disclosure.selected_evidence, 128, id);
  array(disclosure.consent_evidence, 128, id);
}

async function readEvidence(root, path) {
  requireCondition(!isAbsolute(path) && !path.includes('\\') &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..'), 'evidence_path_not_relative');
  const parts = path.split('/');
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    requireCondition((await lstat(current)).isDirectory(), 'evidence_parent_not_directory');
  }
  const file = join(root, ...parts);
  requireCondition(await realpath(dirname(file)) === dirname(file), 'evidence_parent_not_directory');
  // A hard link names the same file with a different path string, so the
  // duplicate-path check in validateManifest cannot see it: carry the
  // device+inode identity back so one artifact cannot be indexed twice.
  // The identity comes from the same open handle the bytes are read
  // through, so it cannot describe a different file than the bytes the
  // digest check authenticates if the path changes in between.
  return readRegularFileBoundedWithIdentity(file, FILE_BYTES);
}

function consentRecord(value) {
  object(value, ['schema_version', 'evidence_kind', 'purpose', 'operator_ref', 'subject_digest',
    'issued_at_ms', 'expires_at_ms', 'decision'], 'invalid_consent_record');
  requireCondition(value.schema_version === 'spawn.bull-pilot-consent-record.v1' && PROVENANCE.includes(value.evidence_kind) &&
    ['participate', 'publish_case_study', 'partner_claim'].includes(value.purpose) && opaque(value.operator_ref) && hash(value.subject_digest) &&
    uint(value.issued_at_ms) && uint(value.expires_at_ms) && value.expires_at_ms > value.issued_at_ms &&
    ['approved', 'withheld', 'revoked'].includes(value.decision), 'invalid_consent_record');
}

function observationRecord(value) {
  object(value, ['schema_version', 'evidence_kind', 'journey_digest', 'original_order_ref', 'event',
    'receipt_ref', 'receipt_evidence', 'receipt_digest', 'observed_at_ms'], 'invalid_observation_record');
  requireCondition(value.schema_version === 'spawn.bull-pilot-observation.v1' && PROVENANCE.includes(value.evidence_kind) &&
    hash(value.journey_digest) && opaque(value.original_order_ref) && EVENTS.includes(value.event) && opaque(value.receipt_ref) &&
    id(value.receipt_evidence) && hash(value.receipt_digest) && uint(value.observed_at_ms), 'invalid_observation_record');
}

function consentGaps(ids, requirements, subject, evidence, now, provenance) {
  const gaps = new Set();
  const accepted = new Set();
  for (const ref of new Set(ids)) {
    const record = evidence(ref, 'consent').parsed;
    const pair = canonical([record.purpose, record.operator_ref]);
    let current = true;
    for (const [condition, reason] of [
      [record.evidence_kind === provenance, 'consent_provenance_mismatch'],
      [requirements.some(([purpose]) => purpose === record.purpose), 'consent_wrong_purpose'],
      [requirements.some(([purpose, operator]) => purpose === record.purpose && operator === record.operator_ref), 'consent_wrong_operator'],
      [record.subject_digest === subject, 'consent_scope_mismatch'],
      [record.issued_at_ms <= now && now < record.expires_at_ms, 'consent_not_current'],
      [record.decision === 'approved', 'consent_not_approved'],
    ]) {
      if (!condition) { gaps.add(reason); current = false; }
    }
    if (current) accepted.add(pair);
  }
  if (requirements.some(pair => !accepted.has(canonical(pair)))) gaps.add('consent_missing');
  return [...gaps].sort();
}

export async function inspectPilotPackage(manifestPath, { now = Date.now() } = {}) {
  requireCondition(uint(now), 'invalid_clock');
  const manifest = json(await readRegularFileBounded(manifestPath, MANIFEST_BYTES));
  validateManifest(manifest);
  const root = await realpath(dirname(resolve(manifestPath)));
  const index = new Map();
  const evidenceFiles = new Set();
  let bytesRead = 0;
  for (const [ref, entry] of Object.entries(manifest.evidence)) {
    const { bytes, identity } = await readEvidence(root, entry.path);
    requireCondition(!evidenceFiles.has(identity), 'duplicate_evidence_path');
    evidenceFiles.add(identity);
    bytesRead += bytes.length;
    requireCondition(bytesRead <= TOTAL_BYTES, 'evidence_total_too_large');
    requireCondition(sha256(bytes) === entry.sha256, 'evidence_digest_mismatch');
    const parsed = ['listing', 'consent', 'observation'].includes(entry.kind) ? json(bytes) : null;
    if (entry.kind === 'consent') consentRecord(parsed);
    if (entry.kind === 'observation') observationRecord(parsed);
    index.set(ref, { kind: entry.kind, digest: entry.sha256, parsed });
  }
  function evidence(ref, kind) {
    if (ref === null) return null;
    const entry = index.get(ref);
    requireCondition(entry && (kind === undefined || entry.kind === kind), 'evidence_reference_mismatch');
    return entry;
  }
  const digest = (ref, kind) => evidence(ref, kind)?.digest ?? null;
  const source = { ...manifest.source, build_evidence: digest(manifest.source.build_evidence, 'build') };
  const originals = new Set();
  const receiptOwners = new Map();
  const receiptBytes = new Map();
  const counts = Object.fromEntries(EVENTS.map(event => [event, 0]));
  const repeatGroups = new Map();
  let duplicateObservations = 0;
  const journeys = manifest.journeys.map((journey, journeyIndex) => {
    const gaps = new Set();
    for (const field of ['repository', 'commit', 'tree', 'build_evidence']) if (source[field] === null) gaps.add('source_' + field + '_missing');
    if (journey.original_order_ref === null) gaps.add('original_order_missing');
    else {
      requireCondition(!originals.has(journey.original_order_ref), 'duplicate_original_order');
      originals.add(journey.original_order_ref);
    }
    const service = {
      service_id: journey.service.service_id, revision: journey.service.revision,
      listing_evidence: digest(journey.service.listing_evidence, 'listing'),
      verifier_evidence: digest(journey.service.verifier_evidence, 'verifier'),
      qualification_evidence: digest(journey.service.qualification_evidence, 'service_qualification'),
    };
    for (const [field, value] of Object.entries(service)) if (value === null) gaps.add('service_' + field + '_missing');
    if (journey.service.listing_evidence !== null) {
      const listing = evidence(journey.service.listing_evidence, 'listing').parsed;
      requireCondition(listing?.service_id === service.service_id && listing?.revision === service.revision, 'service_listing_mismatch');
    }
    const participants = Object.fromEntries(ROLES.map(role => {
      const participant = journey.participants[role];
      const result = { operator_ref: participant.operator_ref, identity_evidence: digest(participant.identity_evidence, 'identity'),
        installation_evidence: digest(participant.installation_evidence, 'installation') };
      for (const [field, value] of Object.entries(result)) if (value === null) gaps.add(role + '_' + field + '_missing');
      return [role, result];
    }));
    const operators = ROLES.map(role => participants[role].operator_ref).filter(value => value !== null);
    if (new Set(operators).size !== operators.length) gaps.add('participant_operators_overlap');
    const independence = digest(journey.independence_evidence, 'independence');
    if (independence === null) gaps.add('independence_record_missing');
    const terms = digest(journey.terms_evidence, 'terms');
    const input = digest(journey.selected_input_evidence, 'input');
    if (terms === null) gaps.add('terms_missing');
    if (input === null) gaps.add('selected_input_missing');
    const venue = { ...journey.venue, decision_evidence: digest(journey.venue.decision_evidence, 'venue_decision') };
    if (venue.principal_custodian === 'unknown' || venue.bull_role === 'unresolved') gaps.add('venue_principal_unresolved');
    if (venue.decision_evidence === null) gaps.add('venue_decision_missing');
    if (venue.principal_custodian === 'marketplace' && venue.bull_role === 'sole_principal') gaps.add('venue_double_principal');
    if (venue.principal_custodian === 'bull' && venue.bull_role !== 'sole_principal') gaps.add('venue_role_mismatch');
    if (venue.bull_role === 'separate_order' && (venue.related_original_order_ref === null ||
      venue.related_original_order_ref === journey.original_order_ref)) gaps.add('venue_separate_original_missing');
    const scope = commitment({ evidence_kind: manifest.evidence_kind, source, direction: journey.direction,
      original_order_ref: journey.original_order_ref, service, terms, input, participants, independence, venue });
    for (const gap of consentGaps(journey.consent_evidence, operators.map(operator => ['participate', operator]),
      scope, evidence, now, manifest.evidence_kind)) gaps.add(gap);
    if (operators.length !== ROLES.length) gaps.add('participation_consent_subjects_missing');
    const uniqueEvents = new Set();
    const seen = new Set();
    for (const ref of journey.records) {
      const record = evidence(ref, 'observation').parsed;
      requireCondition(record.evidence_kind === manifest.evidence_kind, 'observation_provenance_mismatch');
      requireCondition(record.journey_digest === scope && record.original_order_ref === journey.original_order_ref, 'observation_scope_mismatch');
      requireCondition(record.receipt_digest === digest(record.receipt_evidence, 'receipt'), 'receipt_digest_mismatch');
      requireCondition(record.observed_at_ms <= now, 'observation_in_future');
      for (const [registry, key, ownership] of [
        [receiptOwners, record.receipt_ref, canonical([scope, record.event, record.receipt_digest])],
        [receiptBytes, record.receipt_digest, canonical([scope, record.event])],
      ]) {
        requireCondition(!registry.has(key) || registry.get(key) === ownership, 'receipt_reused_across_orders_or_events');
        registry.set(key, ownership);
      }
      const replay = record.event + ':' + record.receipt_digest;
      if (seen.has(replay)) { duplicateObservations++; continue; }
      seen.add(replay);
      counts[record.event]++;
      uniqueEvents.add(record.event);
    }
    if (uniqueEvents.has('released') && uniqueEvents.has('refunded')) gaps.add('reported_terminal_outcomes_conflict');
    if (uniqueEvents.has('referral_paid') && !uniqueEvents.has('referral_attribution')) gaps.add('referral_attribution_record_missing');
    const reportedReviewedPaid = ['funded', 'reviewed_delivery', 'released'].every(event => uniqueEvents.has(event)) && !uniqueEvents.has('refunded');
    if (reportedReviewedPaid && participants.buyer.operator_ref !== null && service.service_id !== null && service.revision !== null) {
      const group = canonical([participants.buyer.operator_ref, service.service_id, service.revision]);
      repeatGroups.set(group, (repeatGroups.get(group) ?? 0) + 1);
    }
    return { index: journeyIndex, direction: journey.direction, scope_digest: scope,
      original_order_present: journey.original_order_ref !== null, supplied_event_kinds: [...uniqueEvents].sort(),
      reported_reviewed_paid_order: reportedReviewedPaid, record_gaps: [...gaps].sort() };
  });
  const packageScope = commitment({ source, journeys: journeys.map(journey => journey.scope_digest) });
  const reportedMetrics = { coverage: 'supplied_records_only', originals: originals.size, observations: counts,
    duplicate_observations_ignored: duplicateObservations,
    reviewed_paid_orders: journeys.filter(journey => journey.reported_reviewed_paid_order).length,
    repeat_purchases: [...repeatGroups.values()].reduce((total, count) => total + Math.max(0, count - 1), 0) };
  const observationDigests = [...new Set(manifest.journeys.flatMap(journey => journey.records.map(ref => digest(ref, 'observation'))))].sort();
  const disclosure = manifest.disclosure;
  const selected = [...new Set(disclosure.selected_evidence.map(ref => digest(ref)))].sort();
  const claims = digest(disclosure.proposed_claims_evidence, 'public_claims');
  const partner = { operator_ref: disclosure.partner.operator_ref, identity_evidence: digest(disclosure.partner.identity_evidence, 'identity') };
  const disclosureScope = commitment({ package_scope_digest: packageScope, selected_evidence: selected,
    proposed_publication_target: disclosure.proposed_publication_target, claims, partner,
    reported_metrics: reportedMetrics, observation_digests: observationDigests });
  const disclosers = [...new Set(manifest.journeys.flatMap(journey => ROLES.map(role => journey.participants[role].operator_ref)).filter(Boolean))];
  const disclosureRequirements = selected.length > 0 || claims !== null ? disclosers.map(operator => ['publish_case_study', operator]) : [];
  const disclosureGaps = new Set();
  if (selected.length > 0 || claims !== null) {
    if (disclosure.proposed_publication_target === null) disclosureGaps.add('publication_target_missing');
    if (manifest.journeys.some(journey => ROLES.some(role => journey.participants[role].operator_ref === null))) disclosureGaps.add('disclosure_subjects_missing');
  }
  if (claims !== null) {
    if (partner.operator_ref === null || partner.identity_evidence === null) disclosureGaps.add('partner_identity_missing');
    if (partner.operator_ref !== null) disclosureRequirements.push(['partner_claim', partner.operator_ref]);
  }
  for (const gap of consentGaps(disclosure.consent_evidence, disclosureRequirements, disclosureScope,
    evidence, now, manifest.evidence_kind)) disclosureGaps.add(gap);
  const complete = journeys.every(journey => journey.record_gaps.length === 0) && disclosureGaps.size === 0;
  return {
    schema_version: 'spawn.bull-pilot-package-report.v1', evaluated_at_ms: now,
    declared_evidence_kind: manifest.evidence_kind,
    status: complete ? 'preparation_records_complete_unverified' : 'incomplete_unverified',
    byte_integrity: 'all_indexed_bytes_match', indexed_files: index.size, indexed_bytes: bytesRead,
    package_scope_digest: packageScope, journeys,
    reported_metrics: reportedMetrics,
    verified_metrics: { funded_orders: null, settled_orders: null, referral_attributions: null, referral_payments: null, repeat_purchases: null },
    disclosure: { scope_digest: disclosureScope, selected_digests: selected, claims_digest: claims,
      record_gaps: [...disclosureGaps].sort() },
    authority: { identity_verified: false, independence_verified: false, consent_verified: false,
      source_build_verified: false, service_acceptance_verified: false, financial_acceptance_verified: false,
      production_readiness_verified: false, publication_authorized: false },
  };
}

async function cli([operation, ...args]) {
  if (operation === 'template' && args.length === 0) {
    return json(await readRegularFileBounded(new URL('./pilot-package.template.json', import.meta.url), MANIFEST_BYTES));
  }
  requireCondition(['check', 'public-preview'].includes(operation) && (args.length === 1 ||
    args.length === 3 && args[1] === '--at-ms' && /^[0-9]+$/.test(args[2])), 'expected_template_check_or_public_preview');
  const report = await inspectPilotPackage(args[0], { now: args.length === 3 ? Number(args[2]) : Date.now() });
  if (operation === 'check') return report;
  return { schema_version: 'spawn.bull-pilot-public-preview.v1', purpose: 'redacted_proposal_for_review',
    declared_evidence_kind: report.declared_evidence_kind, status: report.status,
    package_scope_digest: report.package_scope_digest, byte_integrity: report.byte_integrity,
    reported_metrics: report.reported_metrics, verified_metrics: report.verified_metrics,
    disclosure: report.disclosure, authority: report.authority };
}

if (isCliEntry(import.meta)) {
  try {
    process.stdout.write(JSON.stringify(await cli(process.argv.slice(2)), null, 2) + '\n');
  } catch (error) {
    console.error(/^[a-z_]+$/.test(error?.message) ? error.message : 'file_or_input_unavailable');
    process.exitCode = 1;
  }
}
