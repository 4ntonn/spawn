import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MONID_PROFILE_VERSION,
  MONID_REQUIREMENT_VERSION,
  MONID_ROUTE_VERSION,
  parseQualifiedRoute,
  parseRoomCapabilityProfile,
  parseToolProposal,
  parseToolReceipt,
} from '../src/monid-contracts.ts';

const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function requirement() {
  return {
    version: MONID_REQUIREMENT_VERSION,
    stageId: 'step-01',
    workflowRevision: D('d'),
    stageRevision: D('e'),
    inputSelectors: ['source:supplied-brief'],
    exportSelectors: ['artifact:findings'],
    acceptedArtifactSchema: 'spawn.findings.v1',
    semanticAcceptance: 'Every cited finding names its supplied source id.',
    allowedEffects: ['read'],
    deadlineMs: 3_600_000,
    budgetPolicy: { kind: 'none' },
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
    contribution: 'required',
  };
}

function profile() {
  return {
    version: MONID_PROFILE_VERSION,
    profileId: 'monid-profile-01',
    sourceDefinitionHash: D('a'),
    profileRevision: D('b'),
    roomId: 'room-01',
    roomRevision: D('c'),
    workflowRevision: D('d'),
    stageRequirements: [requirement()],
    allowedEffects: ['read'],
    outputContract: 'spawn.output.v1',
    acceptanceContract: 'spawn.acceptance.v1',
    permittedAlternatives: ['route-02'],
    actorAssignment: { actorId: 'actor-01', role: 'reviewer' },
    exportPolicy: { allowedDestinations: ['room-02'], scope: 'room' },
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
  };
}

test('monid selector, alternative and destination lists are sets', () => {
  assert.equal(parseRoomCapabilityProfile(profile()).roomId, 'room-01');
  const dupInput = profile();
  dupInput.stageRequirements[0]!.inputSelectors.push('source:supplied-brief');
  assert.throws(() => parseRoomCapabilityProfile(dupInput));
  const dupExport = profile();
  dupExport.stageRequirements[0]!.exportSelectors.push('artifact:findings');
  assert.throws(() => parseRoomCapabilityProfile(dupExport));
  const dupAlternative = profile();
  dupAlternative.permittedAlternatives.push('route-02');
  assert.throws(() => parseRoomCapabilityProfile(dupAlternative));
  const dupDestination = profile();
  dupDestination.exportPolicy.allowedDestinations.push('room-02');
  assert.throws(() => parseRoomCapabilityProfile(dupDestination));
});

test('monid route, proposal and receipt lists are sets', () => {
  const route = {
    version: MONID_ROUTE_VERSION,
    routeId: 'route-01',
    endpointId: '/search',
    providerId: 'provider-01',
    adapterRevision: D('a'),
    inspectedMetadataDigest: D('b'),
    effectClasses: ['read'],
    outputSemantics: 'Findings with cited sources.',
    priceBound: { pricing: 'fixed', maxCostMinor: '100', currency: 'USD' },
    idempotency: { keyScope: 'room-01', windowMs: 60_000 },
    cancelBehavior: 'supported',
    artifactRules: ['artifact:findings'],
    qualificationOwner: 'owner-01',
    validFrom: '2026-12-01T00:00:00Z',
    validUntil: '2027-01-01T00:00:00Z',
    lifecycle: 'qualified',
  };
  assert.equal(parseQualifiedRoute(route).routeId, 'route-01');
  assert.throws(() =>
    parseQualifiedRoute({ ...route, artifactRules: ['artifact:findings', 'artifact:findings'] }),
  );
  const proposal = {
    version: 'spawn.monid-tool-proposal.v1',
    proposalId: 'proposal-01',
    roomId: 'room-01',
    stageId: 'step-01',
    workflowRevision: D('d'),
    routeId: 'route-01',
    inputReferences: [D('a')],
    requiredEvidence: ['cited findings'],
    deadlineMs: 3_600_000,
    proposedCost: { interpretation: 'Fixed price.', maxCostMinor: '100' },
    rationale: 'The route matches the stage requirement.',
    modelId: 'model-01',
    authority: 'none',
  };
  assert.equal(parseToolProposal(proposal).proposalId, 'proposal-01');
  assert.throws(() => parseToolProposal({ ...proposal, inputReferences: [D('a'), D('a')] }));
  assert.throws(() =>
    parseToolProposal({ ...proposal, requiredEvidence: ['cited findings', 'cited findings'] }),
  );
  const receipt = {
    version: 'spawn.monid-tool-receipt.v1',
    receiptId: 'receipt-01',
    accountRef: 'account-01',
    tenantRef: 'tenant-01',
    runId: 'run-01',
    originalId: 'original-01',
    liabilityMinor: '100',
    disposition: 'final',
    currency: 'USD',
    units: '1',
    disputeAdjustments: ['fee corrected'],
    reservationReconciliation: { reservationRef: 'reservation-01', reconciled: true },
  };
  assert.equal(parseToolReceipt(receipt).receiptId, 'receipt-01');
  assert.throws(() =>
    parseToolReceipt({ ...receipt, disputeAdjustments: ['fee corrected', 'fee corrected'] }),
  );
});
