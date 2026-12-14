import * as v from 'valibot';

/**
 * Versioned Monid capability contracts (Monid program M01, Spawn issue #1122).
 *
 * These contracts give every Backroom and workflow stage a common, typed way
 * to express required outcomes and eligible tool effects while retaining
 * room-local authority, orchestration, review and memory.
 *
 * Semantics, kept separate by design:
 * - Capability: what a room/stage needs and what a route can do (this module).
 * - Permission: who may invoke it, decided by room authority at admission.
 * - Operational readiness: whether the route is qualified, enabled for the
 *   room, funded and within its validity window right now.
 * A capability alone never grants permission, and permission alone never
 * makes an unqualified or disabled route executable.
 *
 * Model proposals are untrusted plans: a proposal carries `authority: 'none'`
 * and can never enable a route. Provider read-only metadata (an inspected
 * metadata digest) is evidence of inspection only, never execution authority.
 */

export const MONID_PROFILE_VERSION = 'spawn.monid-capability-profile.v1' as const;
export const MONID_ROUTE_VERSION = 'spawn.monid-qualified-route.v1' as const;
export const MONID_BINDING_VERSION = 'spawn.monid-room-route-binding.v1' as const;
export const MONID_REQUIREMENT_VERSION = 'spawn.monid-tool-requirement.v1' as const;
export const MONID_PROPOSAL_VERSION = 'spawn.monid-tool-proposal.v1' as const;
export const MONID_ORIGINAL_VERSION = 'spawn.monid-tool-original.v1' as const;
export const MONID_RESULT_VERSION = 'spawn.monid-tool-result.v1' as const;
export const MONID_RECEIPT_VERSION = 'spawn.monid-tool-receipt.v1' as const;

export const MONID_KNOWN_PROFILE_VERSIONS = [MONID_PROFILE_VERSION] as const;
export const MONID_KNOWN_ROUTE_VERSIONS = [MONID_ROUTE_VERSION] as const;
export const MONID_KNOWN_REQUIREMENT_VERSIONS = [MONID_REQUIREMENT_VERSION] as const;

/** Effect classes: what an operation is allowed to do to the world. */
export const monidEffectClassSchema = v.picklist([
  'read', // read / data export
  'artifact', // artifact generation
  'external', // external mutation or communication
  'financial', // financial action
  'persistent', // persistent-resource creation / renewal
]);
export type MonidEffectClass = v.InferOutput<typeof monidEffectClassSchema>;
export const MONID_EFFECT_CLASSES = ['read', 'artifact', 'external', 'financial', 'persistent'] as const;

/** Route qualification lifecycle. Qualification alone never enables a route. */
export const monidRouteLifecycleSchema = v.picklist([
  'discovered',
  'inspected',
  'qualified',
  'enabled',
  'unavailable',
  'retired',
]);
export type MonidRouteLifecycle = v.InferOutput<typeof monidRouteLifecycleSchema>;

/** Whether a stage contribution is required, optional, or human-supplied. */
export const monidContributionSchema = v.picklist(['required', 'optional', 'human-supplied']);
export type MonidContribution = v.InferOutput<typeof monidContributionSchema>;

/** The three distinct dispatch contracts under one capability discovery view. */
export const monidDispatchKindSchema = v.picklist(['provider-tool', 'connected-agent', 'peer-room']);
export type MonidDispatchKind = v.InferOutput<typeof monidDispatchKindSchema>;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const time = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER));
const moneyMinor = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/));
// Short text is prose a reviewer reads (semantic acceptance, output
// semantics, rationale, dispatch claim): a blank-rendering-only value
// names nothing yet passed minLength(1). Refuse it with the same set
// sibling contracts use (contracts.ts / work-preference.ts); format
// characters embedded in visible prose still pass.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const shortText = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max),
  v.check(value => value.isWellFormed() && value.replace(BLANK_RENDERING, '').length > 0,
    'MONID_TEXT_NOT_VISIBLE'));
// Effect lists name a set of the five classes: downstream checks are
// membership tests, defaultProfileForRoom deduplicates with a Set, and
// unavailableCapabilities reports one row per stage entry, so a duplicate
// entry would report the same (stage, effect) pair repeatedly. Refuse
// duplicates at parse time, as disclosure-policy's setOf does for its sets.
const uniqueStrings = (code: string) =>
  v.check(
    (values: string[]) => new Set(values).size === values.length,
    code,
  );
const effectClassSet = v.pipe(
  v.array(monidEffectClassSchema), v.minLength(1), v.maxLength(5),
  v.check(values => new Set(values).size === values.length, 'MONID_EFFECT_CLASS_DUPLICATE'),
);

function isRealCalendarTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}
// valibot's isoTimestamp also admits offsets such as `+05` or ` +05:00` that
// Date.parse cannot read (NaN). The executability gate compares these bounds
// with Date.parse, so a bound it cannot read must be refused here.
function isReadableTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
const timestamp = v.pipe(
  v.string(),
  v.isoTimestamp(),
  v.check(isRealCalendarTimestamp, 'INVALID_MONID_TIMESTAMP'),
  v.check(isReadableTimestamp, 'INVALID_MONID_TIMESTAMP'),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requirePlainObject(raw: unknown, code: string): asserts raw is Record<string, unknown> {
  // A hostile Proxy's getPrototypeOf trap must fail with the parser's
  // contract code, not surface its own error: this check also runs at the
  // top level, outside snapshotOwnData's guard.
  let plain: boolean;
  try {
    plain = isPlainObject(raw);
  } catch {
    throw new Error(code);
  }
  if (!plain) throw new Error(code);
}

// valibot reads inherited fields and getters, so snapshot own enumerable
// data descriptors into plain objects before schema validation, matching
// parseBinding/parseResearchBinding. Without this a stage requirement whose
// allowedEffects exist only on its prototype parses as granting them. The
// node budget bounds shared-reference expansion while snapshotting; the
// schemas accept at most ~3,600 nodes (a 64-stage profile), so no input the
// schema would accept is refused.
function snapshotOwnDataInner(raw: unknown, code: string, budget: { nodes: number }, depth: number): unknown {
  budget.nodes++;
  if (budget.nodes > 8192 || depth > 16) throw new Error(code);
  if (raw === null || raw === undefined ||
      typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw !== 'object') throw new Error(code);
  if (Array.isArray(raw)) {
    // Workers RPC may stamp the same non-enumerable Symbol.dispose on
    // arrays as on objects; allow that one extra key, nothing else.
    const keys = Reflect.ownKeys(raw);
    const disposeDesc = keys.includes(Symbol.dispose)
      ? Object.getOwnPropertyDescriptor(raw, Symbol.dispose)
      : undefined;
    if (Object.getPrototypeOf(raw) !== Array.prototype ||
        keys.length !== raw.length + 1 + (disposeDesc?.enumerable === false ? 1 : 0) ||
        (keys.includes(Symbol.dispose) && disposeDesc?.enumerable !== false)) {
      throw new Error(code);
    }
    const items: unknown[] = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(raw, i);
      if (desc === undefined || !desc.enumerable || !('value' in desc)) throw new Error(code);
      items[i] = snapshotOwnDataInner(desc.value, code, budget, depth + 1);
    }
    return items;
  }
  requirePlainObject(raw, code);
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(raw, key);
    } catch {
      throw new Error(code);
    }
    // Workers RPC adds a non-enumerable disposer to every object it returns.
    if (key === Symbol.dispose && desc?.enumerable === false) continue;
    if (typeof key !== 'string' || desc === undefined || !desc.enumerable || !('value' in desc)) {
      throw new Error(code);
    }
    copy[key] = snapshotOwnDataInner(desc.value, code, budget, depth + 1);
  }
  return copy;
}

function snapshotOwnData(raw: unknown, code: string): unknown {
  try {
    return snapshotOwnDataInner(raw, code, { nodes: 0 }, 0);
  } catch (error) {
    // A hostile Proxy trap must fail with the parser's contract code, not
    // surface its own error.
    if (error instanceof Error && error.message === code) throw error;
    throw new Error(code);
  }
}

/** One stage's exact requirement: what the stage needs, accepts and allows. */
export const monidStageRequirementSchema = v.strictObject({
  version: v.literal(MONID_REQUIREMENT_VERSION),
  stageId: identifier,
  workflowRevision: digest,
  stageRevision: digest,
  inputSelectors: v.pipe(v.array(shortText(512)), v.minLength(1), v.maxLength(16), uniqueStrings('MONID_SELECTOR_DUPLICATE')),
  exportSelectors: v.pipe(v.array(shortText(512)), v.maxLength(16), uniqueStrings('MONID_SELECTOR_DUPLICATE')),
  acceptedArtifactSchema: identifier,
  semanticAcceptance: shortText(1024),
  allowedEffects: effectClassSet,
  deadlineMs: time,
  budgetPolicy: v.pipe(
    v.strictObject({
      kind: v.picklist(['none', 'bounded']),
      maxCostMinor: v.optional(moneyMinor),
    }),
    v.check(
      (policy) => (policy.kind === 'bounded') === (policy.maxCostMinor !== undefined),
      'INVALID_MONID_BUDGET_POLICY',
    ),
  ),
  reviewer: identifier,
  continuationPoint: identifier,
  contribution: monidContributionSchema,
});
export type MonidStageRequirement = v.InferOutput<typeof monidStageRequirementSchema>;

/**
 * An endpoint path as Monid reports it (for example `/search` or
 * `/users/{id}`). Segments are safe path characters only: no `..`, no empty
 * segments, no query string or fragment, no absolute URL. Every Monid
 * boundary carries `endpointId` in this grammar — discovered/inspected
 * endpoints, review receipts, registry records and run requests — and
 * qualify/run compare a route's endpointId against that path, so the route
 * schema must accept the same grammar or no parsed route can ever qualify.
 */
export function isValidMonidEndpointPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length < 1 || value.length > 200) return false;
  if (!value.startsWith('/')) return false;
  if (value.includes('?') || value.includes('#') || value.includes('\\')) return false;
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return false;
  return segments.every((segment) => /^[A-Za-z0-9._~{}-]+$/.test(segment));
}
const endpointPath = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(200),
  v.check((value: string) => isValidMonidEndpointPath(value), 'INVALID_MONID_ENDPOINT_PATH'),
);

/** A qualified tool route: endpoint identity, semantics, bounds and validity. */
export const monidQualifiedRouteSchema = v.strictObject({
  version: v.literal(MONID_ROUTE_VERSION),
  routeId: identifier,
  endpointId: endpointPath,
  providerId: identifier,
  adapterRevision: digest,
  inspectedMetadataDigest: digest,
  effectClasses: effectClassSet,
  outputSemantics: shortText(1024),
  priceBound: v.strictObject({
    pricing: v.picklist(['fixed', 'metered']),
    maxCostMinor: moneyMinor,
    currency: v.literal('USD'),
  }),
  idempotency: v.strictObject({ keyScope: identifier, windowMs: time }),
  cancelBehavior: v.picklist(['supported', 'unsupported']),
  artifactRules: v.pipe(v.array(shortText(512)), v.maxLength(8), uniqueStrings('MONID_ARTIFACT_RULE_DUPLICATE')),
  qualificationOwner: identifier,
  validFrom: timestamp,
  validUntil: timestamp,
  revocationReason: v.optional(shortText(512)),
  lifecycle: monidRouteLifecycleSchema,
});
export type MonidQualifiedRoute = v.InferOutput<typeof monidQualifiedRouteSchema>;

/** Room-local enablement of a route. Qualification and enablement are separate:
 * a qualified route is still not executable until a room binding enables it. */
export const monidRoomRouteBindingSchema = v.strictObject({
  version: v.literal(MONID_BINDING_VERSION),
  roomId: identifier,
  routeId: identifier,
  state: v.picklist(['enabled', 'disabled']),
  enabledBy: identifier,
  enabledAt: timestamp,
  expiresAt: v.optional(timestamp),
});
export type MonidRoomRouteBinding = v.InferOutput<typeof monidRoomRouteBindingSchema>;

/** A room's versioned capability profile. */
const monidRoomCapabilityProfileObject = v.strictObject({
  version: v.literal(MONID_PROFILE_VERSION),
  profileId: identifier,
  sourceDefinitionHash: digest,
  profileRevision: digest,
  roomId: identifier,
  roomRevision: digest,
  workflowRevision: digest,
  // A stageId identifies one requirement: the executability gate looks a
  // stage up by id, so two requirements under one id would let the first
  // one's allowedEffects govern while unavailableCapabilities iterates
  // both. Refuse the ambiguous profile instead of picking a winner.
  stageRequirements: v.pipe(
    v.array(monidStageRequirementSchema),
    v.minLength(1),
    v.maxLength(64),
    v.check(
      (requirements) =>
        new Set(requirements.map((requirement) => requirement.stageId)).size ===
        requirements.length,
      'MONID_STAGE_REQUIREMENT_DUPLICATE',
    ),
  ),
  allowedEffects: effectClassSet,
  outputContract: identifier,
  acceptanceContract: identifier,
  permittedAlternatives: v.pipe(v.array(identifier), v.maxLength(16), uniqueStrings('MONID_ALTERNATIVE_DUPLICATE')),
  actorAssignment: v.strictObject({ actorId: identifier, role: identifier }),
  exportPolicy: v.strictObject({
    allowedDestinations: v.pipe(v.array(identifier), v.maxLength(16), uniqueStrings('MONID_DESTINATION_DUPLICATE')),
    scope: v.picklist(['room', 'workflow', 'public']),
  }),
  payerReference: v.optional(identifier),
  reviewer: identifier,
  continuationPoint: identifier,
  supersedes: v.optional(digest),
});
export const monidRoomCapabilityProfileSchema = v.pipe(
  monidRoomCapabilityProfileObject,
  v.check(
    (profile) =>
      profile.stageRequirements.every(
        (requirement) =>
          requirement.workflowRevision === profile.workflowRevision,
      ),
    'MONID_STAGE_WORKFLOW_REVISION_MISMATCH',
  ),
);
export type MonidRoomCapabilityProfile = v.InferOutput<typeof monidRoomCapabilityProfileSchema>;

/** A model-authored tool proposal: an untrusted plan, never authority. */
export const monidToolProposalSchema = v.strictObject({
  version: v.literal(MONID_PROPOSAL_VERSION),
  proposalId: identifier,
  roomId: identifier,
  stageId: identifier,
  workflowRevision: digest,
  routeId: identifier,
  inputReferences: v.pipe(v.array(digest), v.maxLength(16), uniqueStrings('MONID_INPUT_REFERENCE_DUPLICATE')),
  requiredEvidence: v.pipe(v.array(shortText(512)), v.maxLength(16), uniqueStrings('MONID_REQUIRED_EVIDENCE_DUPLICATE')),
  deadlineMs: time,
  proposedCost: v.strictObject({ interpretation: shortText(1024), maxCostMinor: moneyMinor }),
  rationale: shortText(1024),
  modelId: identifier,
  authority: v.literal('none'),
});
export type MonidToolProposal = v.InferOutput<typeof monidToolProposalSchema>;

/** A durable tool original: the exact operation, kept before dispatch. */
export const monidToolOriginalSchema = v.strictObject({
  version: v.literal(MONID_ORIGINAL_VERSION),
  originalId: identifier,
  operationId: identifier,
  attemptId: identifier,
  attemptOrdinal: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER)),
  roomId: identifier,
  stageId: identifier,
  dispatchKind: monidDispatchKindSchema,
  exactRequestDigest: digest,
  authorityRef: identifier,
  reservationRef: identifier,
  dispatchClaim: shortText(1024),
  idempotencyKey: identifier,
  idempotencyWindowMs: time,
  providerRunId: v.optional(identifier),
  recoveryState: v.picklist(['pending', 'dispatched', 'acknowledged', 'reconciling', 'settled', 'failed']),
});
export type MonidToolOriginal = v.InferOutput<typeof monidToolOriginalSchema>;

/** A tool result: provider evidence, validation, review and exact stage return. */
export const monidToolResultSchema = v.pipe(
  v.strictObject({
    version: v.literal(MONID_RESULT_VERSION),
    resultId: identifier,
    originalId: identifier,
    providerEvidenceRef: identifier,
    normalizedResult: v.pipe(v.string(), v.maxLength(32_768)),
    artifactHash: v.optional(digest),
    artifactProvenance: v.optional(shortText(1024)),
    schemaValidation: v.picklist(['passed', 'failed']),
    domainValidation: v.picklist(['passed', 'failed']),
    reviewDecision: v.picklist(['accepted', 'revision-needed', 'rejected']),
    stageReturn: identifier,
  }),
  v.check(
    (result) =>
      result.reviewDecision !== 'accepted' ||
      (result.schemaValidation === 'passed' && result.domainValidation === 'passed'),
    'INVALID_MONID_RESULT_ACCEPTANCE',
  ),
  v.check(
    (result) =>
      (result.artifactHash === undefined) ===
      (result.artifactProvenance === undefined),
    'INVALID_MONID_RESULT_ARTIFACT',
  ),
);
export type MonidToolResult = v.InferOutput<typeof monidToolResultSchema>;

/** A financial receipt: authenticated billing disposition for one original. */
export const monidToolReceiptSchema = v.pipe(
  v.strictObject({
    version: v.literal(MONID_RECEIPT_VERSION),
    receiptId: identifier,
    accountRef: identifier,
    tenantRef: identifier,
    runId: identifier,
    originalId: identifier,
    liabilityMinor: moneyMinor,
    disposition: v.picklist(['estimated', 'provisional', 'final']),
    currency: v.literal('USD'),
    units: moneyMinor,
    refundMinor: v.optional(moneyMinor),
    disputeAdjustments: v.optional(v.pipe(v.array(shortText(512)), v.maxLength(8), uniqueStrings('MONID_DISPUTE_ADJUSTMENT_DUPLICATE'))),
    reservationReconciliation: v.strictObject({ reservationRef: identifier, reconciled: v.boolean() }),
  }),
  v.check(
    (receipt) =>
      receipt.refundMinor === undefined ||
      BigInt(receipt.refundMinor) <= BigInt(receipt.liabilityMinor),
    'INVALID_MONID_RECEIPT_REFUND',
  ),
);
export type MonidToolReceipt = v.InferOutput<typeof monidToolReceiptSchema>;

export function parseRoomCapabilityProfile(raw: unknown): MonidRoomCapabilityProfile {
  requirePlainObject(raw, 'MONID_PROFILE_INVALID');
  return v.parse(monidRoomCapabilityProfileSchema, snapshotOwnData(raw, 'MONID_PROFILE_INVALID'));
}

export function parseQualifiedRoute(raw: unknown): MonidQualifiedRoute {
  requirePlainObject(raw, 'MONID_ROUTE_INVALID');
  return v.parse(monidQualifiedRouteSchema, snapshotOwnData(raw, 'MONID_ROUTE_INVALID'));
}

export function parseRoomRouteBinding(raw: unknown): MonidRoomRouteBinding {
  requirePlainObject(raw, 'MONID_BINDING_INVALID');
  return v.parse(monidRoomRouteBindingSchema, snapshotOwnData(raw, 'MONID_BINDING_INVALID'));
}

export function parseToolProposal(raw: unknown): MonidToolProposal {
  requirePlainObject(raw, 'MONID_PROPOSAL_INVALID');
  return v.parse(monidToolProposalSchema, snapshotOwnData(raw, 'MONID_PROPOSAL_INVALID'));
}

export function parseToolOriginal(raw: unknown): MonidToolOriginal {
  requirePlainObject(raw, 'MONID_ORIGINAL_INVALID');
  return v.parse(monidToolOriginalSchema, snapshotOwnData(raw, 'MONID_ORIGINAL_INVALID'));
}

export function parseToolResult(raw: unknown): MonidToolResult {
  requirePlainObject(raw, 'MONID_RESULT_INVALID');
  return v.parse(monidToolResultSchema, snapshotOwnData(raw, 'MONID_RESULT_INVALID'));
}

export function parseToolReceipt(raw: unknown): MonidToolReceipt {
  requirePlainObject(raw, 'MONID_RECEIPT_INVALID');
  return v.parse(monidToolReceiptSchema, snapshotOwnData(raw, 'MONID_RECEIPT_INVALID'));
}

export type MonidExecutableCheck =
  | { executable: true }
  | { executable: false; reason: string };

/**
 * Decide whether a route may execute for one room and stage right now.
 * Fails closed: any unknown version, any unqualified/disabled/expired/revoked
 * route, any binding mismatch, any room binding not yet enabled or expired, any effect outside
 * the stage's allowance or the profile's room-level ceiling, a route price
 * bound above the stage's budget policy, a malformed
 * clock, or a missing stage requirement means "not executable". A model
 * proposal, catalog entry, role name or room template is never consulted
 * here and can never enable a route: only a qualified route plus an enabled
 * room binding can.
 */
export function isRouteExecutableForRoom(
  profile: MonidRoomCapabilityProfile,
  route: MonidQualifiedRoute,
  binding: MonidRoomRouteBinding | undefined,
  stageId: string,
  nowMs: number = Date.now(),
): MonidExecutableCheck {
  if (!MONID_KNOWN_PROFILE_VERSIONS.includes(profile.version as never)) {
    return { executable: false, reason: 'MONID_PROFILE_VERSION_UNKNOWN' };
  }
  if (!MONID_KNOWN_ROUTE_VERSIONS.includes(route.version as never)) {
    return { executable: false, reason: 'MONID_ROUTE_VERSION_UNKNOWN' };
  }
  if (route.lifecycle === 'discovered' || route.lifecycle === 'inspected') {
    return { executable: false, reason: 'MONID_ROUTE_NOT_QUALIFIED' };
  }
  if (route.lifecycle === 'unavailable') {
    return { executable: false, reason: 'MONID_ROUTE_UNAVAILABLE' };
  }
  if (route.lifecycle === 'retired') {
    return { executable: false, reason: 'MONID_ROUTE_RETIRED' };
  }
  if (route.revocationReason !== undefined) {
    return { executable: false, reason: 'MONID_ROUTE_REVOKED' };
  }
  if (binding === undefined || binding.state !== 'enabled') {
    return { executable: false, reason: 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM' };
  }
  if (binding.roomId !== profile.roomId || binding.routeId !== route.routeId) {
    return { executable: false, reason: 'MONID_ROUTE_BINDING_MISMATCH' };
  }
  if (!Number.isFinite(nowMs)) {
    return { executable: false, reason: 'MONID_CLOCK_INVALID' };
  }
  // A binding enables the route from enabledAt on, the same lower bound the
  // route's own validFrom sets. Written as !(bound <= now) so a NaN bound
  // fails closed.
  if (!(Date.parse(binding.enabledAt) <= nowMs)) {
    return { executable: false, reason: 'MONID_BINDING_NOT_YET_ENABLED' };
  }
  // Written as !(now <= bound) so a bound Date.parse cannot read (NaN) fails
  // closed instead of comparing false and never expiring.
  if (binding.expiresAt !== undefined && !(nowMs <= Date.parse(binding.expiresAt))) {
    return { executable: false, reason: 'MONID_BINDING_EXPIRED' };
  }
  const matches = profile.stageRequirements.filter((stage) => stage.stageId === stageId);
  if (matches.length === 0) {
    return { executable: false, reason: 'MONID_STAGE_REQUIREMENT_MISSING' };
  }
  // The schema refuses duplicate stageIds, but a profile built in code
  // (defaultProfileForRoom) never passes through it. Fail closed rather
  // than let the first duplicate's allowedEffects govern the stage.
  if (matches.length > 1) {
    return { executable: false, reason: 'MONID_STAGE_REQUIREMENT_DUPLICATE' };
  }
  const requirement = matches[0]!;
  if (requirement.workflowRevision !== profile.workflowRevision) {
    return { executable: false, reason: 'MONID_STAGE_WORKFLOW_REVISION_MISMATCH' };
  }
  const forbidden = route.effectClasses.filter(
    (effect) => !requirement.allowedEffects.includes(effect) || !profile.allowedEffects.includes(effect),
  );
  if (forbidden.length > 0) {
    return { executable: false, reason: 'MONID_EFFECT_NOT_PERMITTED' };
  }
  if (!(nowMs >= Date.parse(route.validFrom) && nowMs <= Date.parse(route.validUntil))) {
    return { executable: false, reason: 'MONID_ROUTE_EXPIRED' };
  }
  // Operational readiness includes funding: the route's price bound must fit
  // the stage's budget policy. 'none' is a zero budget, so only a free route
  // executes; 'bounded' caps the price at maxCostMinor, inclusive. Amounts
  // are compared as BigInt so a 16-digit minor amount never loses precision.
  // A record built without the parser (a 'bounded' policy with no bound, or
  // an amount moneyMinor would refuse) fails closed instead of throwing or
  // being read leniently by BigInt.
  const moneyValue = (value: unknown): bigint | undefined =>
    typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)
      ? BigInt(value) : undefined;
  const priceMinor = moneyValue(route.priceBound.maxCostMinor);
  const policy = requirement.budgetPolicy;
  const budgetMinor = policy.kind === 'none' && policy.maxCostMinor === undefined
    ? 0n : policy.kind === 'bounded' ? moneyValue(policy.maxCostMinor) : undefined;
  if (priceMinor === undefined || budgetMinor === undefined || priceMinor > budgetMinor) {
    return { executable: false, reason: 'MONID_BUDGET_EXCEEDED' };
  }
  return { executable: true };
}

export function assertRouteExecutableForRoom(
  profile: MonidRoomCapabilityProfile,
  route: MonidQualifiedRoute,
  binding: MonidRoomRouteBinding | undefined,
  stageId: string,
  nowMs: number = Date.now(),
): void {
  const check = isRouteExecutableForRoom(profile, route, binding, stageId, nowMs);
  if (!check.executable) throw new Error(check.reason);
}

/**
 * The default interface for a new room: no active provider credentials, no
 * budget and no payer. Nothing is executable; availability is reported
 * truthfully by {@link unavailableCapabilities}.
 */
export function defaultProfileForRoom(input: {
  roomId: string;
  sourceDefinitionHash: string;
  profileRevision: string;
  roomRevision: string;
  workflowRevision: string;
  stageRequirements: MonidStageRequirement[];
  outputContract: string;
  acceptanceContract: string;
  reviewer: string;
  continuationPoint: string;
  actorAssignment: { actorId: string; role: string };
}): MonidRoomCapabilityProfile {
  // Validate the constructed profile against its own schema instead of
  // returning one the contract itself rejects: empty stageRequirements
  // derived an empty allowedEffects (both require minLength 1), a roomId
  // over 186 characters overflowed the identifier cap once prefixed, and
  // malformed digests/identifiers in the input passed through unchecked.
  // Such a profile was only refused later, at parse time, far from the
  // construction that produced it.
  return parseRoomCapabilityProfile({
    version: MONID_PROFILE_VERSION,
    profileId: `monid-default-${input.roomId}`,
    sourceDefinitionHash: input.sourceDefinitionHash,
    profileRevision: input.profileRevision,
    roomId: input.roomId,
    roomRevision: input.roomRevision,
    workflowRevision: input.workflowRevision,
    stageRequirements: input.stageRequirements,
    allowedEffects: [...new Set(input.stageRequirements.flatMap((stage) => stage.allowedEffects))],
    outputContract: input.outputContract,
    acceptanceContract: input.acceptanceContract,
    permittedAlternatives: [],
    actorAssignment: input.actorAssignment,
    exportPolicy: { allowedDestinations: [], scope: 'room' },
    payerReference: undefined,
    reviewer: input.reviewer,
    continuationPoint: input.continuationPoint,
    supersedes: undefined,
  });
}

/**
 * Truthfully report which (stage, effect) pairs have no enabled route.
 * A default profile with no bindings reports every required effect as
 * unavailable; an enabled, qualified route removes its effects from the list.
 */
export function unavailableCapabilities(
  profile: MonidRoomCapabilityProfile,
  routes: readonly MonidQualifiedRoute[],
  bindings: readonly MonidRoomRouteBinding[],
  nowMs: number = Date.now(),
): Array<{ stageId: string; effectClass: MonidEffectClass; reason: string }> {
  const unavailable: Array<{ stageId: string; effectClass: MonidEffectClass; reason: string }> = [];
  for (const requirement of profile.stageRequirements) {
    for (const effect of requirement.allowedEffects) {
      // Any executable (route, binding) pair covers the effect. Taking only
      // the first same-room binding for a route would let a stale disabled
      // or expired binding listed before an enabled one falsely report the
      // effect as unavailable.
      const covered = routes.some((route) => route.effectClasses.includes(effect) &&
        bindings.some((binding) => binding.routeId === route.routeId &&
          binding.roomId === profile.roomId &&
          isRouteExecutableForRoom(profile, route, binding, requirement.stageId, nowMs).executable));
      if (!covered) {
        unavailable.push({ stageId: requirement.stageId, effectClass: effect, reason: 'MONID_NO_ENABLED_ROUTE' });
      }
    }
  }
  return unavailable;
}

/**
 * Backward-compatible version negotiation: the requested version is accepted
 * only when the peer supports it. Unknown versions fail explicitly instead of
 * silently falling back to a different contract.
 */
export function negotiateMonidVersion(supportedVersions: readonly string[], requestedVersion: string): string {
  if (!supportedVersions.includes(requestedVersion)) {
    throw new Error('MONID_VERSION_NOT_SUPPORTED');
  }
  return requestedVersion;
}

/**
 * Supersede a profile with a newer revision. Historical originals are
 * preserved by reference and never rewritten: a profile or policy change
 * keeps the originals that were admitted under the old revision.
 * The successor must be a new revision of the same room's profile: a profile
 * bound to another room, or one that reuses the old revision, never
 * supersedes it.
 */
export function supersedeProfile(
  previous: MonidRoomCapabilityProfile,
  next: MonidRoomCapabilityProfile,
  originals: readonly MonidToolOriginal[],
): { profile: MonidRoomCapabilityProfile; retainedOriginals: readonly MonidToolOriginal[] } {
  if (
    next.supersedes !== previous.profileRevision ||
    next.profileRevision === previous.profileRevision ||
    next.roomId !== previous.roomId
  ) {
    throw new Error('MONID_SUPERSEDE_MISMATCH');
  }
  return { profile: next, retainedOriginals: originals };
}
