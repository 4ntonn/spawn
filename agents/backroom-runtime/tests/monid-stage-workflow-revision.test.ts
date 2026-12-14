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

function requirement(workflowRevision: string): MonidStageRequirement {
  return {
    version: MONID_REQUIREMENT_VERSION,
    stageId: 'step-01',
    workflowRevision,
    stageRevision: D('e'),
    inputSelectors: ['source:supplied-brief'],
    exportSelectors: [],
    acceptedArtifactSchema: 'spawn.findings.v1',
    semanticAcceptance: 'Every cited finding names its supplied source id.',
    allowedEffects: ['financial'],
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

test('a profile whose stage requirement pins another workflow revision is refused', () => {
  assert.throws(
    () => parseRoomCapabilityProfile(profile([requirement(D('9'))])),
    /MONID_STAGE_WORKFLOW_REVISION_MISMATCH/,
  );
  assert.equal(
    parseRoomCapabilityProfile(profile([requirement(D('d'))]))
      .stageRequirements.length,
    1,
  );
});

test('the executability gate fails closed on a hand-built mismatched requirement', () => {
  assert.deepEqual(
    isRouteExecutableForRoom(
      profile([requirement(D('9'))]),
      route,
      binding,
      'step-01',
      NOW,
    ),
    { executable: false, reason: 'MONID_STAGE_WORKFLOW_REVISION_MISMATCH' },
  );
  assert.deepEqual(
    isRouteExecutableForRoom(
      profile([requirement(D('d'))]),
      route,
      binding,
      'step-01',
      NOW,
    ),
    { executable: true },
  );
});
