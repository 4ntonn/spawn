import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import {
  MONID_PROFILE_VERSION,
  MONID_REQUIREMENT_VERSION,
  MONID_ROUTE_VERSION,
  assertRouteExecutableForRoom,
  defaultProfileForRoom,
  isRouteExecutableForRoom,
  negotiateMonidVersion,
  parseQualifiedRoute,
  parseRoomCapabilityProfile,
  parseRoomRouteBinding,
  parseToolOriginal,
  parseToolProposal,
  parseToolReceipt,
  parseToolResult,
  supersedeProfile,
  unavailableCapabilities,
  type MonidQualifiedRoute,
  type MonidRoomCapabilityProfile,
  type MonidRoomRouteBinding,
  type MonidStageRequirement,
  type MonidToolOriginal,
} from '../src/monid-contracts.ts';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const fixturesPath = fileURLToPath(new NodeURL('./fixtures/monid-examples.json', import.meta.url));

const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function requirement(overrides: Partial<MonidStageRequirement> = {}): MonidStageRequirement {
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
    ...overrides,
  };
}

function profile(overrides: Partial<MonidRoomCapabilityProfile> = {}): MonidRoomCapabilityProfile {
  return {
    version: MONID_PROFILE_VERSION,
    profileId: 'monid-profile-01',
    sourceDefinitionHash: D('a'),
    profileRevision: D('b'),
    roomId: 'room-01',
    roomRevision: D('c'),
    workflowRevision: D('d'),
    stageRequirements: [requirement()],
    allowedEffects: ['read', 'artifact'],
    outputContract: 'spawn.findings.v1',
    acceptanceContract: 'spawn.findings-acceptance.v1',
    permittedAlternatives: [],
    actorAssignment: { actorId: 'agent-01', role: 'researcher' },
    exportPolicy: { allowedDestinations: ['room-01'], scope: 'room' },
    reviewer: 'reviewer-01',
    continuationPoint: 'step-02',
    ...overrides,
  };
}

function route(overrides: Partial<MonidQualifiedRoute> = {}): MonidQualifiedRoute {
  return {
    version: MONID_ROUTE_VERSION,
    routeId: 'route-read-01',
    endpointId: '/search',
    providerId: 'provider-read-01',
    adapterRevision: D('1'),
    inspectedMetadataDigest: D('2'),
    effectClasses: ['read'],
    outputSemantics: 'Returns supplied-source evidence reads only; no external writes.',
    priceBound: { pricing: 'fixed', maxCostMinor: '0', currency: 'USD' },
    idempotency: { keyScope: 'route-read-01', windowMs: 604_800_000 },
    cancelBehavior: 'supported',
    artifactRules: ['artifact:findings'],
    qualificationOwner: 'qualifier-01',
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: '2027-06-01T00:00:00.000Z',
    lifecycle: 'qualified',
    ...overrides,
  };
}

function binding(overrides: Partial<MonidRoomRouteBinding> = {}): MonidRoomRouteBinding {
  return {
    version: 'spawn.monid-room-route-binding.v1',
    roomId: 'room-01',
    routeId: 'route-read-01',
    state: 'enabled',
    enabledBy: 'owner-01',
    enabledAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

function original(overrides: Partial<MonidToolOriginal> = {}): MonidToolOriginal {
  return {
    version: 'spawn.monid-tool-original.v1',
    originalId: 'original-01',
    operationId: 'operation-01',
    attemptId: 'attempt-01',
    attemptOrdinal: 0,
    roomId: 'room-01',
    stageId: 'step-01',
    dispatchKind: 'provider-tool',
    exactRequestDigest: D('3'),
    authorityRef: 'authority-01',
    reservationRef: 'reservation-01',
    dispatchClaim: 'First attempt of operation-01.',
    idempotencyKey: 'idempotency-01',
    idempotencyWindowMs: 604_800_000,
    recoveryState: 'pending',
    ...overrides,
  };
}

test('a valid profile, route, binding, proposal, original, result and receipt all parse', () => {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  assert.equal(parseRoomCapabilityProfile(fixtures.valid.profile).roomId, 'room-native-01');
  assert.equal(parseQualifiedRoute(fixtures.valid.route).routeId, 'route-read-01');
  assert.equal(parseRoomRouteBinding(fixtures.valid.binding).state, 'enabled');
  assert.equal(parseToolProposal(fixtures.valid.proposal).authority, 'none');
  assert.equal(parseToolOriginal(fixtures.valid.original).recoveryState, 'pending');
  assert.equal(parseToolResult(fixtures.valid.result).reviewDecision, 'accepted');
  assert.equal(parseToolReceipt(fixtures.valid.receipt).disposition, 'final');
});

test('unknown capability, effect and profile versions fail explicitly', () => {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  assert.throws(() => parseRoomCapabilityProfile(fixtures.rejected.profileUnknownVersion));
  assert.throws(() => parseQualifiedRoute(fixtures.rejected.routeUnknownEffect));
  assert.throws(() => parseToolProposal(fixtures.rejected.proposalWithAuthority));
  assert.throws(() => parseToolOriginal(fixtures.rejected.originalUnknownRecoveryState));
  assert.throws(() => parseToolReceipt(fixtures.rejected.receiptNegativeLiability));
  assert.throws(() => parseRoomCapabilityProfile({ ...profile(), version: 'spawn.monid-capability-profile.v2' }));
  assert.throws(() => parseQualifiedRoute({ ...route(), version: 'spawn.monid-qualified-route.v9' }));
});

test('a discovered endpoint cannot become executable through a model statement', () => {
  const discovered = route({ lifecycle: 'discovered' });
  const proposal = parseToolProposal({
    version: 'spawn.monid-tool-proposal.v1',
    proposalId: 'proposal-01',
    roomId: 'room-01',
    stageId: 'step-01',
    workflowRevision: D('d'),
    routeId: 'route-read-01',
    inputReferences: [],
    requiredEvidence: [],
    deadlineMs: 3_600_000,
    proposedCost: { interpretation: 'The model says this route is executable.', maxCostMinor: '0' },
    rationale: 'A model statement, not authority.',
    modelId: 'synthetic-native-conformance',
    authority: 'none',
  });
  assert.equal(proposal.authority, 'none');
  assert.deepEqual(isRouteExecutableForRoom(profile(), discovered, binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_NOT_QUALIFIED' });
  assert.throws(() => assertRouteExecutableForRoom(profile(), discovered, binding(), 'step-01', NOW),
    /MONID_ROUTE_NOT_QUALIFIED/);
});

test('read-only metadata alone is not execution authority', () => {
  // The route carries a real inspected metadata digest, and the room binding
  // is enabled — but the route is only inspected, never qualified.
  const inspected = route({ lifecycle: 'inspected' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), inspected, binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_NOT_QUALIFIED' });
});

test('a qualified route is not executable until enabled for the room', () => {
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), undefined, 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding({ state: 'disabled' }), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding(), 'step-01', NOW), { executable: true });
});

test('an enabled route cannot execute an effect the stage does not allow', () => {
  const financial = route({ routeId: 'route-pay-01', effectClasses: ['financial'] });
  const payBinding = binding({ routeId: 'route-pay-01' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), financial, payBinding, 'step-01', NOW),
    { executable: false, reason: 'MONID_EFFECT_NOT_PERMITTED' });
});

test('an expired room binding cannot execute even when the route is in window', () => {
  // Binding expired yesterday; the route itself is in window (valid until 2027-06-01).
  const expired = binding({ expiresAt: '2026-12-09T00:00:00.000Z' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), expired, 'step-01', NOW),
    { executable: false, reason: 'MONID_BINDING_EXPIRED' });
  assert.throws(() => assertRouteExecutableForRoom(profile(), route(), expired, 'step-01', NOW),
    /MONID_BINDING_EXPIRED/);
  // A binding expiring in the future still executes, as does one with no expiry.
  const live = binding({ expiresAt: '2027-01-01T00:00:00.000Z' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), live, 'step-01', NOW), { executable: true });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding(), 'step-01', NOW), { executable: true });
  // A malformed clock fails closed: NaN compares false against both window ends.
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding(), 'step-01', Number.NaN),
    { executable: false, reason: 'MONID_CLOCK_INVALID' });
});

test('a room binding enabled for a later time does not execute before it', () => {
  // The owner enabled the route for this room from tomorrow; the route itself
  // is in window. Like the route's validFrom, enabledAt is a lower bound.
  const scheduled = binding({ enabledAt: '2026-12-11T00:00:00.000Z' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), scheduled, 'step-01', NOW),
    { executable: false, reason: 'MONID_BINDING_NOT_YET_ENABLED' });
  assert.throws(() => assertRouteExecutableForRoom(profile(), route(), scheduled, 'step-01', NOW),
    /MONID_BINDING_NOT_YET_ENABLED/);
  // unavailableCapabilities reports the read effect as unavailable until then.
  assert.deepEqual(unavailableCapabilities(profile(), [route()], [scheduled], NOW), [
    { stageId: 'step-01', effectClass: 'read', reason: 'MONID_NO_ENABLED_ROUTE' },
    { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
  ]);
  // From enabledAt on, the same binding executes; the bound is inclusive.
  const at = Date.parse('2026-12-11T00:00:00.000Z');
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), scheduled, 'step-01', at), { executable: true });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), scheduled, 'step-01', at - 1),
    { executable: false, reason: 'MONID_BINDING_NOT_YET_ENABLED' });
  // An offset is read as the same instant: 01:00+01:00 is midnight UTC.
  const offset = binding({ enabledAt: '2026-12-11T01:00:00+01:00' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), offset, 'step-01', at), { executable: true });
  // A record built without the parser and an unreadable enabledAt fails closed.
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding({ enabledAt: '2026-12-09T00:00:00+00' }), 'step-01', NOW),
    { executable: false, reason: 'MONID_BINDING_NOT_YET_ENABLED' });
});

test('a window bound Date.parse cannot read never leaves a binding or route executable', () => {
  // isoTimestamp accepts an hour-only or space-separated offset, but Date.parse
  // returns NaN for it. Both bounds below are long past.
  const unreadable = ['2026-12-09T00:00:00+00', '2026-12-09T00:00:00 +00:00'];
  for (const value of unreadable) {
    assert.ok(Number.isNaN(Date.parse(value)));
    assert.throws(() => parseRoomRouteBinding({ ...binding(), expiresAt: value }), /INVALID_MONID_TIMESTAMP/);
    assert.throws(() => parseQualifiedRoute({ ...route(), validUntil: value }), /INVALID_MONID_TIMESTAMP/);
    assert.throws(() => parseQualifiedRoute({ ...route(), validFrom: value }), /INVALID_MONID_TIMESTAMP/);
    // A record built without the parser still fails closed at the gate.
    assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding({ expiresAt: value }), 'step-01', NOW),
      { executable: false, reason: 'MONID_BINDING_EXPIRED' });
    assert.deepEqual(isRouteExecutableForRoom(profile(), route({ validUntil: value }), binding(), 'step-01', NOW),
      { executable: false, reason: 'MONID_ROUTE_EXPIRED' });
    assert.deepEqual(isRouteExecutableForRoom(profile(), route({ validFrom: value }), binding(), 'step-01', NOW),
      { executable: false, reason: 'MONID_ROUTE_EXPIRED' });
    assert.deepEqual(unavailableCapabilities(profile(), [route()], [binding({ expiresAt: value })], NOW).length, 2);
  }
  // Readable offsets keep working: +0000 and a space-separated Z are the same instants.
  assert.equal(parseRoomRouteBinding({ ...binding(), expiresAt: '2027-01-01T00:00:00+0000' }).expiresAt,
    '2027-01-01T00:00:00+0000');
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding({ expiresAt: '2027-01-01 00:00:00Z' }), 'step-01', NOW),
    { executable: true });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding({ expiresAt: '2026-12-09T00:00:00+0000' }), 'step-01', NOW),
    { executable: false, reason: 'MONID_BINDING_EXPIRED' });
});

test('the profile allowedEffects ceiling binds even when the stage allows the effect', () => {
  const wideStage = requirement({ allowedEffects: ['read', 'financial'] });
  const narrowProfile = profile({ allowedEffects: ['read'], stageRequirements: [wideStage] });
  const financial = route({ routeId: 'route-pay-01', effectClasses: ['financial'] });
  const payBinding = binding({ routeId: 'route-pay-01' });
  assert.deepEqual(isRouteExecutableForRoom(narrowProfile, financial, payBinding, 'step-01', NOW),
    { executable: false, reason: 'MONID_EFFECT_NOT_PERMITTED' });
  // An effect the profile allows still executes.
  assert.deepEqual(isRouteExecutableForRoom(narrowProfile, route(), binding(), 'step-01', NOW), { executable: true });
});

test('unavailable, retired, revoked and expired routes fail closed', () => {
  assert.deepEqual(isRouteExecutableForRoom(profile(), route({ lifecycle: 'unavailable' }), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_UNAVAILABLE' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route({ lifecycle: 'retired' }), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_RETIRED' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route({ revocationReason: 'Provider key rotated.' }), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_REVOKED' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route({ validUntil: '2026-12-09T00:00:00.000Z' }), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_EXPIRED' });
  assert.deepEqual(isRouteExecutableForRoom(profile(), route(), binding(), 'step-99', NOW),
    { executable: false, reason: 'MONID_STAGE_REQUIREMENT_MISSING' });
});

test('a new room gets the default interface and truthfully reports unavailable capabilities', () => {
  const fresh = defaultProfileForRoom({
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
  });
  assert.equal(fresh.payerReference, undefined);
  assert.deepEqual(fresh.exportPolicy, { allowedDestinations: [], scope: 'room' });
  const noneAvailable = unavailableCapabilities(fresh, [route()], [], NOW);
  assert.deepEqual(noneAvailable, [
    { stageId: 'step-01', effectClass: 'read', reason: 'MONID_NO_ENABLED_ROUTE' },
    { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
  ]);
  // Enabling one qualified read route removes only the read effect.
  const readRoute = route({ routeId: 'route-read-01' });
  const readBinding = binding({ roomId: 'room-new-01', routeId: 'route-read-01' });
  assert.deepEqual(unavailableCapabilities(fresh, [readRoute], [readBinding], NOW), [
    { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
  ]);
});

test('unavailableCapabilities does not let another room’s binding shadow this room’s enabled binding', () => {
  const fresh = defaultProfileForRoom({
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
  });
  const readRoute = route({ routeId: 'route-read-01' });
  // Another room's binding for the same route is listed first; the room's own
  // enabled binding must still cover the effect.
  const otherRoomBinding = binding({ roomId: 'room-other-01', routeId: 'route-read-01' });
  const ownBinding = binding({ roomId: 'room-new-01', routeId: 'route-read-01' });
  assert.deepEqual(unavailableCapabilities(fresh, [readRoute], [otherRoomBinding, ownBinding], NOW), [
    { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
  ]);
});

test('unavailableCapabilities does not let a stale same-room binding shadow an enabled one', () => {
  const readRoute = route({ routeId: 'route-read-01' });
  // profile() requires read + artifact; the read route covers only read, so
  // artifact stays unavailable in every case below.
  const artifactOnly = [
    { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
  ];
  // A disabled binding for the same room and route listed before the
  // enabled one must not hide the enabled route.
  assert.deepEqual(
    unavailableCapabilities(profile(), [readRoute],
      [binding({ state: 'disabled' }), binding()], NOW),
    artifactOnly);
  // Same for an expired binding listed before the enabled one.
  assert.deepEqual(
    unavailableCapabilities(profile(), [readRoute],
      [binding({ expiresAt: '2026-12-09T00:00:00.000Z' }), binding()], NOW),
    artifactOnly);
  // With only the stale bindings, read is still truthfully unavailable.
  assert.deepEqual(
    unavailableCapabilities(profile(), [readRoute],
      [binding({ state: 'disabled' }),
        binding({ expiresAt: '2026-12-09T00:00:00.000Z' })], NOW),
    [
      { stageId: 'step-01', effectClass: 'read', reason: 'MONID_NO_ENABLED_ROUTE' },
      { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
    ]);
});

test('version negotiation accepts a known version and rejects an unknown one', () => {
  assert.equal(negotiateMonidVersion([MONID_PROFILE_VERSION], MONID_PROFILE_VERSION), MONID_PROFILE_VERSION);
  assert.throws(() => negotiateMonidVersion([MONID_PROFILE_VERSION], 'spawn.monid-capability-profile.v2'),
    /MONID_VERSION_NOT_SUPPORTED/);
});

test('superseding a profile preserves historical originals', () => {
  const previous = profile();
  const next = profile({ profileRevision: D('f'), supersedes: D('b') });
  const admitted = [original()];
  const { profile: kept, retainedOriginals } = supersedeProfile(previous, next, admitted);
  assert.equal(kept.profileRevision, D('f'));
  assert.equal(retainedOriginals, admitted);
  assert.equal(retainedOriginals[0].originalId, 'original-01');
  assert.throws(() => supersedeProfile(previous, profile({ profileRevision: D('f'), supersedes: D('9') }), admitted),
    /MONID_SUPERSEDE_MISMATCH/);
});

test('a profile for another room or with the old revision never supersedes this room profile', () => {
  const previous = profile();
  const admitted = [original()];
  // Another room's profile names this room's revision in supersedes. It must
  // not take over room-01's profile or carry room-01's admitted originals.
  const otherRoom = profile({ roomId: 'room-other-01', profileRevision: D('f'), supersedes: D('b') });
  assert.throws(() => supersedeProfile(previous, otherRoom, admitted), /MONID_SUPERSEDE_MISMATCH/);
  // A successor that keeps the old revision would rewrite what that revision
  // means for the originals admitted under it.
  const sameRevision = profile({ allowedEffects: ['read', 'artifact', 'financial'], supersedes: D('b') });
  assert.throws(() => supersedeProfile(previous, sameRevision, admitted), /MONID_SUPERSEDE_MISMATCH/);
  // A new revision for the same room still supersedes, with a new profile id too.
  const next = profile({ profileId: 'monid-profile-02', profileRevision: D('f'), supersedes: D('b') });
  assert.equal(supersedeProfile(previous, next, admitted).profile, next);
});

test('examples cover a native room, a private room, a connected agent and a peer-room contribution without importing another room authority', () => {
  const native = profile({ roomId: 'room-native-01', actorAssignment: { actorId: 'agent-native-01', role: 'researcher' } });
  const privateRoom = profile({
    roomId: 'room-private-01',
    profileId: 'monid-profile-private-01',
    actorAssignment: { actorId: 'owner-private-01', role: 'owner' },
    exportPolicy: { allowedDestinations: [], scope: 'room' },
  });
  const connected = profile({
    roomId: 'room-connected-01',
    profileId: 'monid-profile-connected-01',
    actorAssignment: { actorId: 'agent-connected-01', role: 'connected-agent' },
  });
  const peer = profile({
    roomId: 'room-peer-01',
    profileId: 'monid-profile-peer-01',
    actorAssignment: { actorId: 'agent-peer-01', role: 'peer-room' },
  });
  const rooms = [native, privateRoom, connected, peer];
  assert.equal(new Set(rooms.map((entry) => entry.roomId)).size, 4);
  assert.equal(new Set(rooms.map((entry) => entry.actorAssignment.actorId)).size, 4);
  // A peer-room proposal from room-peer-01 cannot execute using room-native-01's binding.
  const nativeBinding = binding({ roomId: 'room-native-01' });
  assert.deepEqual(isRouteExecutableForRoom(peer, route(), nativeBinding, 'step-01', NOW),
    { executable: false, reason: 'MONID_ROUTE_BINDING_MISMATCH' });
  // Each room's own binding works for its own profile.
  assert.deepEqual(isRouteExecutableForRoom(native, route(), nativeBinding, 'step-01', NOW), { executable: true });
});

test('machine-validated examples: the fixture file parses valid entries and rejects invalid ones', () => {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  assert.equal(Object.keys(fixtures.valid).length, 7);
  assert.equal(Object.keys(fixtures.rejected).length, 5);
  assert.doesNotThrow(() => parseRoomCapabilityProfile(fixtures.valid.profile));
  assert.doesNotThrow(() => parseQualifiedRoute(fixtures.valid.route));
  assert.throws(() => parseRoomCapabilityProfile(fixtures.rejected.profileUnknownVersion));
  assert.throws(() => parseQualifiedRoute(fixtures.rejected.routeUnknownEffect));
});

test('an accepted tool result cannot carry a failed validation', () => {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  const result = fixtures.valid.result;
  assert.equal(parseToolResult(result).reviewDecision, 'accepted');
  for (const failed of [{ schemaValidation: 'failed' }, { domainValidation: 'failed' }]) {
    assert.throws(() => parseToolResult({ ...result, ...failed }), /INVALID_MONID_RESULT_ACCEPTANCE/);
  }
  assert.equal(
    parseToolResult({ ...result, reviewDecision: 'rejected', schemaValidation: 'failed' })
      .reviewDecision,
    'rejected',
  );
});

test('effect class lists are sets: duplicate entries are refused', () => {
  // allowedEffects/effectClasses name a set of the five effect classes
  // (maxLength 5, membership-checked downstream, deduplicated by
  // defaultProfileForRoom). A duplicate stage entry otherwise parses and
  // unavailableCapabilities reports the same (stage, effect) row once per
  // copy, so the parsed contract must refuse duplicates outright.
  assert.throws(() => parseRoomCapabilityProfile(profile({
    stageRequirements: [requirement({ allowedEffects: ['read', 'read', 'read'] })],
  })));
  assert.throws(() => parseRoomCapabilityProfile(profile({
    allowedEffects: ['read', 'artifact', 'read'],
  })));
  assert.throws(() => parseQualifiedRoute(route({ effectClasses: ['read', 'read'] })));
  // The full set of five distinct classes still parses.
  const all = ['read', 'artifact', 'external', 'financial', 'persistent'] as const;
  assert.deepEqual(parseQualifiedRoute(route({ effectClasses: [...all] })).effectClasses, [...all]);
  assert.deepEqual(parseRoomCapabilityProfile(profile({ allowedEffects: [...all] })).allowedEffects, [...all]);
});

test('a tool receipt refund must not exceed its liability', () => {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  const receipt = fixtures.valid.receipt;
  assert.equal(parseToolReceipt(receipt).disposition, 'final');
  assert.equal(
    parseToolReceipt({ ...receipt, liabilityMinor: '100', refundMinor: '100' }).refundMinor,
    '100',
  );
  assert.throws(
    () => parseToolReceipt({ ...receipt, liabilityMinor: '100', refundMinor: '250' }),
    /INVALID_MONID_RECEIPT_REFUND/,
  );
});

test('a budget policy must match its kind: none carries no bound, bounded requires one', () => {
  // A 'bounded' policy without maxCostMinor bounds nothing, and a 'none'
  // policy carrying one is ambiguous about whether the stage is funded.
  assert.throws(() => parseRoomCapabilityProfile(profile({
    stageRequirements: [requirement({ budgetPolicy: { kind: 'bounded' } })],
  })), /INVALID_MONID_BUDGET_POLICY/);
  assert.throws(() => parseRoomCapabilityProfile(profile({
    stageRequirements: [requirement({ budgetPolicy: { kind: 'none', maxCostMinor: '100' } })],
  })), /INVALID_MONID_BUDGET_POLICY/);
  // Both well-formed policies still parse.
  assert.deepEqual(parseRoomCapabilityProfile(profile()).stageRequirements[0].budgetPolicy,
    { kind: 'none' });
  assert.deepEqual(parseRoomCapabilityProfile(profile({
    stageRequirements: [requirement({ budgetPolicy: { kind: 'bounded', maxCostMinor: '100' } })],
  })).stageRequirements[0].budgetPolicy, { kind: 'bounded', maxCostMinor: '100' });
});

test('a route priced above the stage budget is not executable', () => {
  const priced = (maxCostMinor: string) => route({
    priceBound: { pricing: 'fixed', maxCostMinor, currency: 'USD' },
  });
  const bounded = profile({
    stageRequirements: [requirement({ budgetPolicy: { kind: 'bounded', maxCostMinor: '100' } })],
  });
  // profile() has budgetPolicy 'none': a zero budget, so only a free route runs.
  assert.deepEqual(isRouteExecutableForRoom(profile(), priced('500'), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
  assert.throws(() => assertRouteExecutableForRoom(profile(), priced('500'), binding(), 'step-01', NOW),
    /MONID_BUDGET_EXCEEDED/);
  assert.deepEqual(isRouteExecutableForRoom(profile(), priced('0'), binding(), 'step-01', NOW),
    { executable: true });
  // A bounded budget caps the price bound, inclusive of the bound itself.
  assert.deepEqual(isRouteExecutableForRoom(bounded, priced('500'), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
  assert.deepEqual(isRouteExecutableForRoom(bounded, priced('101'), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
  assert.deepEqual(isRouteExecutableForRoom(bounded, priced('100'), binding(), 'step-01', NOW),
    { executable: true });
  assert.deepEqual(isRouteExecutableForRoom(bounded, priced('99'), binding(), 'step-01', NOW),
    { executable: true });
  // unavailableCapabilities truthfully reports an over-budget route as no
  // enabled route, instead of claiming the effect is covered.
  assert.deepEqual(unavailableCapabilities(profile(), [priced('500')], [binding()], NOW), [
    { stageId: 'step-01', effectClass: 'read', reason: 'MONID_NO_ENABLED_ROUTE' },
    { stageId: 'step-01', effectClass: 'artifact', reason: 'MONID_NO_ENABLED_ROUTE' },
  ]);
  // Records built without the parser fail closed: a 'bounded' policy with no
  // bound, and a price moneyMinor would refuse, never execute.
  const unbounded = profile({
    stageRequirements: [requirement({ budgetPolicy: { kind: 'bounded' } })],
  });
  assert.deepEqual(isRouteExecutableForRoom(unbounded, priced('0'), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
  assert.deepEqual(isRouteExecutableForRoom(bounded, priced('0x10'), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
  const ambiguous = profile({ stageRequirements: [requirement({
    budgetPolicy: { kind: 'none', maxCostMinor: '100' },
  })] });
  assert.deepEqual(isRouteExecutableForRoom(ambiguous, priced('0'), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
  assert.deepEqual(isRouteExecutableForRoom(bounded, priced(100 as unknown as string), binding(), 'step-01', NOW),
    { executable: false, reason: 'MONID_BUDGET_EXCEEDED' });
});

test('a stage budget is bounded only with a cap, and none carries none', () => {
  assert.throws(() => parseRoomCapabilityProfile(profile({ stageRequirements: [requirement({ budgetPolicy: { kind: 'bounded' } })] })), /INVALID_MONID_BUDGET_POLICY/);
  assert.throws(() => parseRoomCapabilityProfile(profile({ stageRequirements: [requirement({ budgetPolicy: { kind: 'none', maxCostMinor: '500' } })] })), /INVALID_MONID_BUDGET_POLICY/);
  const bounded = parseRoomCapabilityProfile(profile({ stageRequirements: [requirement({ budgetPolicy: { kind: 'bounded', maxCostMinor: '500' } })] }));
  assert.equal(bounded.stageRequirements[0].budgetPolicy.maxCostMinor, '500');
});

test('a tool result artifact hash and its provenance come together', () => {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  const result = fixtures.valid.result;
  assert.equal(parseToolResult(result).reviewDecision, 'accepted');
  const { artifactHash: _hash, artifactProvenance: _provenance, ...withoutArtifact } = result;
  assert.equal(parseToolResult(withoutArtifact).reviewDecision, 'accepted');
  assert.throws(
    () => parseToolResult({ ...withoutArtifact, artifactHash: result.artifactHash }),
    /INVALID_MONID_RESULT_ARTIFACT/,
  );
  assert.throws(
    () => parseToolResult({ ...withoutArtifact, artifactProvenance: result.artifactProvenance }),
    /INVALID_MONID_RESULT_ARTIFACT/,
  );
});
