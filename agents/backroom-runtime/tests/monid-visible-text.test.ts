import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MONID_PROFILE_VERSION,
  MONID_REQUIREMENT_VERSION,
  MONID_ROUTE_VERSION,
  parseQualifiedRoute,
  parseRoomCapabilityProfile,
} from '../src/monid-contracts.ts';

const D = (ch: string) => `sha256:${ch.repeat(64)}`;
const requirement = (semanticAcceptance: string) => ({
  version: MONID_REQUIREMENT_VERSION,
  stageId: 'step-01',
  workflowRevision: D('d'),
  stageRevision: D('e'),
  inputSelectors: ['source:supplied-brief'],
  exportSelectors: ['artifact:findings'],
  acceptedArtifactSchema: 'spawn.findings.v1',
  semanticAcceptance,
  allowedEffects: ['read'],
  deadlineMs: 3_600_000,
  budgetPolicy: { kind: 'none' },
  reviewer: 'reviewer-01',
  continuationPoint: 'step-02',
  contribution: 'required',
});
const profile = (semanticAcceptance: string) => ({
  version: MONID_PROFILE_VERSION,
  profileId: 'monid-profile-01',
  sourceDefinitionHash: D('a'),
  profileRevision: D('b'),
  roomId: 'room-01',
  roomRevision: D('c'),
  workflowRevision: D('d'),
  stageRequirements: [requirement(semanticAcceptance)],
  allowedEffects: ['read'],
  outputContract: 'spawn.findings.v1',
  acceptanceContract: 'spawn.findings-acceptance.v1',
  permittedAlternatives: [],
  actorAssignment: { actorId: 'agent-01', role: 'researcher' },
  exportPolicy: { allowedDestinations: ['room-01'], scope: 'room' },
  reviewer: 'reviewer-01',
  continuationPoint: 'step-02',
});
const route = (outputSemantics: string) => ({
  version: MONID_ROUTE_VERSION,
  routeId: 'route-read-01',
  endpointId: '/read',
  providerId: 'provider-read-01',
  adapterRevision: D('1'),
  inspectedMetadataDigest: D('2'),
  effectClasses: ['read'],
  outputSemantics,
  priceBound: { pricing: 'fixed', maxCostMinor: '0', currency: 'USD' },
  idempotency: { keyScope: 'route-read-01', windowMs: 604_800_000 },
  cancelBehavior: 'supported',
  artifactRules: ['artifact:findings'],
  qualificationOwner: 'qualifier-01',
  validFrom: '2026-12-01T00:00:00.000Z',
  validUntil: '2027-06-01T00:00:00.000Z',
  lifecycle: 'qualified',
});

test('monid short text must contain visible text', () => {
  const blanks = ['\u200b', '\u2800', '\u0085', '\u0007', '\ufff9', '\u{13430}', '\u115f', '   ', '\u0301', '\u20d0'];
  for (const blank of blanks) {
    assert.throws(() => parseRoomCapabilityProfile(profile(blank)));
    assert.throws(() => parseQualifiedRoute(route(blank)));
  }
  assert.equal(
    parseRoomCapabilityProfile(profile('Every cited finding names its source.')).roomId,
    'room-01',
  );
  assert.equal(
    parseQualifiedRoute(route('Returns evidence reads only; no external writes.')).routeId,
    'route-read-01',
  );
  // Format characters embedded in visible prose stay accepted.
  assert.equal(parseQualifiedRoute(route('Launch \u200bflow')).routeId, 'route-read-01');
});
