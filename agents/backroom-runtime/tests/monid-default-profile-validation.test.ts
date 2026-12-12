import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MONID_REQUIREMENT_VERSION,
  defaultProfileForRoom,
  parseRoomCapabilityProfile,
  type MonidStageRequirement,
} from '../src/monid-contracts.ts';

const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function requirement(): MonidStageRequirement {
  return {
    version: MONID_REQUIREMENT_VERSION,
    stageId: 'step-01',
    workflowRevision: D('d'),
    stageRevision: D('e'),
    inputSelectors: ['source:supplied-brief'],
    exportSelectors: ['artifact:findings'],
    acceptedArtifactSchema: 'spawn.findings.v1',
    semanticAcceptance: 'Every cited finding names its supplied source id.',
    allowedEffects: ['read', 'artifact'],
    deadlineMs: 3_600_000,
    budgetPolicy: { kind: 'none' },
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
    contribution: 'required',
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    roomId: 'room-new-01',
    sourceDefinitionHash: D('a'),
    profileRevision: D('b'),
    roomRevision: D('c'),
    workflowRevision: D('d'),
    stageRequirements: [requirement()],
    outputContract: 'spawn.findings.v1',
    acceptanceContract: 'spawn.findings-acceptance.v1',
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
    actorAssignment: { actorId: 'agent-new-01', role: 'researcher' },
    ...overrides,
  } as Parameters<typeof defaultProfileForRoom>[0];
}

test('defaultProfileForRoom refuses inputs that would build a schema-invalid profile', () => {
  // Empty stageRequirements also derives an empty allowedEffects; both
  // fields require minLength 1 in monidRoomCapabilityProfileSchema.
  assert.throws(() => defaultProfileForRoom(input({ stageRequirements: [] })));
  // A roomId at the 200-char identifier cap overflows it once prefixed
  // with "monid-default-" (214 chars).
  assert.throws(() => defaultProfileForRoom(input({ roomId: 'r'.repeat(200) })));
  // Malformed digests/identifiers must not pass through unchecked.
  assert.throws(() => defaultProfileForRoom(input({ sourceDefinitionHash: 'not-a-digest' })));
  assert.throws(() => defaultProfileForRoom(input({ reviewer: 'has space' })));
});

test('defaultProfileForRoom still builds a valid default profile', () => {
  const fresh = defaultProfileForRoom(input());
  assert.equal(fresh.profileId, 'monid-default-room-new-01');
  assert.equal(fresh.payerReference, undefined);
  assert.deepEqual(fresh.allowedEffects, ['read', 'artifact']);
  assert.deepEqual(fresh.exportPolicy, { allowedDestinations: [], scope: 'room' });
  // The returned profile satisfies its own contract.
  assert.deepEqual(parseRoomCapabilityProfile(fresh), fresh);
});
