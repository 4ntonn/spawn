import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MONID_PROFILE_VERSION,
  MONID_REQUIREMENT_VERSION,
  MONID_ROUTE_VERSION,
  isRouteExecutableForRoom,
  parseRoomCapabilityProfile,
  type MonidQualifiedRoute,
  type MonidRoomCapabilityProfile,
  type MonidRoomRouteBinding,
  type MonidStageRequirement,
} from '../src/monid-contracts.ts';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function requirement(
  allowedEffects: MonidStageRequirement['allowedEffects'],
  stageRevision: string,
): MonidStageRequirement {
  return {
    version: MONID_REQUIREMENT_VERSION,
    stageId: 'step-01',
    workflowRevision: D('d'),
    stageRevision,
    inputSelectors: ['source:supplied-brief'],
    exportSelectors: [],
    acceptedArtifactSchema: 'spawn.findings.v1',
    semanticAcceptance: 'Every cited finding names its supplied source id.',
    allowedEffects,
    deadlineMs: 3_600_000,
    budgetPolicy: { kind: 'none' },
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
    contribution: 'required',
  };
}

function profile(
  stageRequirements: MonidStageRequirement[],
): MonidRoomCapabilityProfile {
  return {
    version: MONID_PROFILE_VERSION,
    profileId: 'monid-profile-01',
    sourceDefinitionHash: D('a'),
    profileRevision: D('b'),
    roomId: 'room-01',
    roomRevision: D('c'),
    workflowRevision: D('d'),
    stageRequirements,
    allowedEffects: ['read', 'financial'],
    outputContract: 'spawn.findings.v1',
    acceptanceContract: 'spawn.findings-acceptance.v1',
    permittedAlternatives: [],
    actorAssignment: { actorId: 'agent-01', role: 'researcher' },
    exportPolicy: { allowedDestinations: ['room-01'], scope: 'room' },
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
  };
}

const route: MonidQualifiedRoute = {
  version: MONID_ROUTE_VERSION,
  routeId: 'route-pay-01',
  endpointId: 'endpoint-pay-01',
  providerId: 'provider-pay-01',
  adapterRevision: D('1'),
  inspectedMetadataDigest: D('2'),
  effectClasses: ['financial'],
  outputSemantics: 'Executes a bounded payment only.',
  priceBound: { pricing: 'fixed', maxCostMinor: '0', currency: 'USD' },
  idempotency: { keyScope: 'route-pay-01', windowMs: 604_800_000 },
  cancelBehavior: 'supported',
  artifactRules: [],
  qualificationOwner: 'qualifier-01',
  validFrom: '2026-12-01T00:00:00.000Z',
  validUntil: '2027-06-01T00:00:00.000Z',
  lifecycle: 'qualified',
};

const binding: MonidRoomRouteBinding = {
  version: 'spawn.monid-room-route-binding.v1',
  roomId: 'room-01',
  routeId: 'route-pay-01',
  state: 'enabled',
  enabledBy: 'owner-01',
  enabledAt: '2026-12-09T00:00:00.000Z',
};

test('a profile with two requirements for one stageId is refused', () => {
  const duplicate = profile([
    requirement(['financial'], D('e')),
    requirement(['read'], D('f')),
  ]);
  assert.throws(() => parseRoomCapabilityProfile(duplicate));
  // The same requirements under distinct stageIds still parse.
  const distinct = profile([
    requirement(['financial'], D('e')),
    { ...requirement(['read'], D('f')), stageId: 'step-02' },
  ]);
  assert.equal(parseRoomCapabilityProfile(distinct).stageRequirements.length, 2);
});

test('the executability gate fails closed on a hand-built duplicate stageId', () => {
  // defaultProfileForRoom builds a profile without parsing it, so the gate
  // itself must not let the first duplicate govern: here the first allows
  // financial and the second is read-only.
  const duplicate = profile([
    requirement(['financial'], D('e')),
    requirement(['read'], D('f')),
  ]);
  assert.deepEqual(
    isRouteExecutableForRoom(duplicate, route, binding, 'step-01', NOW),
    { executable: false, reason: 'MONID_STAGE_REQUIREMENT_DUPLICATE' },
  );
  const single = profile([requirement(['financial'], D('e'))]);
  assert.deepEqual(
    isRouteExecutableForRoom(single, route, binding, 'step-01', NOW),
    { executable: true },
  );
});
