import * as v from 'valibot';
import type { MonidEffectClass, MonidQualifiedRoute } from './monid-contracts.ts';
import {
  MONID_ADAPTER_REVISION,
  MonidAdapterError,
  canonicalJson,
  isValidMonidEndpointPath,
  monidHttpMethodSchema,
  monidPriceInterpretationSchema,
  sha256Digest,
  type MonidInspectedEndpoint,
  type MonidPriceInterpretation,
} from './monid-http-adapter.ts';

/**
 * Qualified endpoint registry (Monid program M02, Spawn issue #1123).
 *
 * A record pins what SPAWN can actually know about a hosted endpoint at
 * qualification time: the local adapter revision, the inspected time, the
 * inspected metadata digest and the input-schema digest. It does NOT pin the
 * remote hosted revision — Monid has no revision pinning — so drift is
 * detected by re-inspection, and a drifted record invalidates fresh
 * admission until the new revision is assessed and re-qualified.
 *
 * Rules, fail closed:
 * - Only a qualified record admits a fresh proposal; an invalidated or
 *   retired record rejects it.
 * - In-flight requests keep the metadata snapshot they were admitted with
 *   and expose `unpinnedUpstreamChangeRisk` when drift appears afterwards.
 * - Routes requiring stronger remote immutability stay unavailable until
 *   that guarantee is qualified (recorded explicitly, never assumed).
 * - Qualification needs an independent reviewer: the adapter cannot
 *   qualify its own work. An 'independent' receipt is a claim, not
 *   verification — the registry only accepts one a trusted review
 *   verifier has confirmed (see `MonidReviewVerifier`); without a
 *   verifier wired, real admission is held and the receipt is refused.
 *   The same check runs when records are restored, so a serialized
 *   record cannot smuggle an unverified review back in.
 * - A receipt is verified in isolation, but that proves nothing about
 *   the record carrying it: qualification and restore share one invariant
 *   check binding the receipt to the enclosing record (provider,
 *   endpoint, adapter revision, schema digest, reviewed metadata digest
 *   and billing ceiling). A valid trusted receipt transplanted into a
 *   different record fails closed at restore time.
 * - The record keeps the reviewed metadata digest
 *   (`reviewedMetadataDigest`, the evidence) separate from the latest
 *   observation (`inspectedMetadataDigest`): a metadata-only refresh
 *   moves the observation but never rewrites the evidence, so a
 *   refreshed record still restores without a new review.
 * - Admission binds to the stored reviewed identity, not just the record
 *   id (reused when a replacement overwrites an invalidated record): a
 *   superseded record object cannot admit against its replacement. A
 *   record qualified under an older adapter revision cannot admit until
 *   reassessed, and retirement is enforced at qualification and at
 *   admission — a past-sunset endpoint never admits, assess cycle or not.
 * - Applying a drift assessment binds the same way: an assessment computed
 *   against a superseded record cannot invalidate or refresh the
 *   replacement that reused its record id, and a fresh inspection of a
 *   different endpoint cannot be applied to this record.
 */

export const MONID_ENDPOINT_RECORD_VERSION = 'spawn.monid-endpoint-record.v1' as const;
export const MONID_QUALIFICATION_VERSION = 'spawn.monid-qualification.v1' as const;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const moneyMinor = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/));
const shortText = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max));
const longText = (max: number) => v.pipe(v.string(), v.maxLength(max));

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
// valibot's isoTimestamp also admits offsets such as `+00` or ` +00:00` that
// Date.parse cannot read (NaN). Sunset/inspected bounds are compared with
// Date.parse, so a bound it cannot read must be refused here — otherwise a
// past sunset compares as not-yet-passed and the endpoint stays qualified.
function isReadableTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
const timestamp = v.pipe(
  v.string(),
  v.isoTimestamp(),
  v.check(isRealCalendarTimestamp, 'INVALID_MONID_TIMESTAMP'),
  v.check(isReadableTimestamp, 'INVALID_MONID_TIMESTAMP'),
);
const endpointPath = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(200),
  v.check((value: string) => isValidMonidEndpointPath(value), 'INVALID_MONID_ENDPOINT_PATH'),
);

/** Drift kinds, in assessment priority order (retirement first). */
export const monidDriftKindSchema = v.picklist(['none', 'schema', 'effect', 'price', 'retired', 'metadata', 'adapter']);
export type MonidDriftKind = v.InferOutput<typeof monidDriftKindSchema>;

export const monidEndpointLifecycleSchema = v.picklist(['qualified', 'invalidated', 'retired']);
export type MonidEndpointLifecycle = v.InferOutput<typeof monidEndpointLifecycleSchema>;

/**
 * A verified independent review receipt. The receipt is bound to the exact
 * thing reviewed — adapter revision, endpoint, inspected digests and billing
 * bound — so a reviewer label cannot be reused across endpoints, revisions
 * or bounds. `qualify` verifies every binding before a record is created;
 * a receipt that does not match the inspected endpoint is refused.
 *
 * `kind: 'fixture'` marks a receipt generated by a test (for example the
 * documented Exa record, reviewer `reviewer-01`). Fixture receipts qualify
 * a record for drift coverage, but the record is never eligible for real
 * admission — `admitProposal` refuses it. A real review is `kind:
 * 'independent'`; the adapter cannot qualify its own work and never issues
 * receipts for itself.
 *
 * A receipt object alone proves nothing about who issued it: `kind:
 * 'independent'` is a claim until the registry's trusted review verifier
 * (`MonidReviewVerifier`, wired by the host) confirms this exact receipt.
 * Without a verifier, `qualify` refuses an independent receipt and record
 * restore refuses an independent record — real admission stays held until
 * the boundary is wired.
 */
export const monidReviewReceiptSchema = v.strictObject({
  version: v.literal(MONID_QUALIFICATION_VERSION),
  receiptId: identifier,
  reviewer: identifier,
  reviewedAt: timestamp,
  adapterRevision: digest,
  providerId: identifier,
  endpointId: endpointPath,
  schemaDigest: digest,
  inspectedMetadataDigest: digest,
  maxCostMinor: moneyMinor,
  kind: v.picklist(['independent', 'fixture']),
  notes: v.optional(longText(2048)),
});
export type MonidReviewReceipt = v.InferOutput<typeof monidReviewReceiptSchema>;

/**
 * A trusted review verifier: the boundary that turns a caller-supplied
 * receipt into a verified review. The registry never trusts a receipt's
 * `kind: 'independent'` claim on its own — `qualify` and record restore
 * both require the configured verifier to confirm this exact receipt
 * (receipt id, reviewer, adapter revision, endpoint, inspected digests
 * and billing bound). When no verifier is wired, no independent receipt
 * can be accepted and real admission is held: fixture receipts still
 * qualify for drift coverage, but they can never admit a real call.
 *
 * A host wires a verifier whose trust root it controls — for example an
 * allowlist of reviews the maintainer actually issued (see
 * `createAllowlistReviewVerifier`). The verifier is a runtime dependency
 * of the registry instance; it is never serialized with the records, so a
 * restored registry must be given the same (or an equivalent) verifier
 * before it can accept real-admission records again.
 */
export interface MonidReviewVerifier {
  /** True only when this exact receipt was issued by an authorized independent reviewer. */
  verifyReceipt(receipt: MonidReviewReceipt): boolean;
}

/** One trusted review, as recorded by the host that issued it. */
export interface MonidTrustedReviewEntry {
  receiptId: string;
  reviewer: string;
  adapterRevision: string;
  providerId: string;
  endpointId: string;
  schemaDigest: string;
  inspectedMetadataDigest: string;
  maxCostMinor: string;
}

/**
 * A verifier backed by an explicit allowlist of trusted reviews. A receipt
 * verifies only when every binding matches an entry exactly — same receipt
 * id, reviewer, adapter revision, endpoint, inspected digests and billing
 * bound. A receipt that merely claims to be independent, or one whose
 * bindings differ from the recorded review, does not verify.
 */
export function createAllowlistReviewVerifier(entries: readonly MonidTrustedReviewEntry[]): MonidReviewVerifier {
  const trusted = new Set(entries.map((entry) => canonicalJson(entry)));
  return {
    verifyReceipt(receipt: MonidReviewReceipt): boolean {
      return trusted.has(
        canonicalJson({
          receiptId: receipt.receiptId,
          reviewer: receipt.reviewer,
          adapterRevision: receipt.adapterRevision,
          providerId: receipt.providerId,
          endpointId: receipt.endpointId,
          schemaDigest: receipt.schemaDigest,
          inspectedMetadataDigest: receipt.inspectedMetadataDigest,
          maxCostMinor: receipt.maxCostMinor,
        }),
      );
    },
  };
}

export interface MonidEndpointRegistryOptions {
  /**
   * Trusted review verifier (see `MonidReviewVerifier`). When absent, an
   * 'independent' receipt is refused outright: real admission is held
   * until a trusted verifier is wired. Fixture receipts are unaffected —
   * they qualify for drift coverage but never admit.
   */
  reviewVerifier?: MonidReviewVerifier;
  /**
   * Clock for sunset enforcement (defaults to `Date.now`). Retirement is
   * enforced at qualification and at admission, not only when an
   * assess/apply cycle happens to run, so tests inject a fixed clock.
   */
  now?: () => number;
}

/** One independently reviewed qualification record for one endpoint. */
export const monidQualifiedEndpointRecordSchema = v.strictObject({
  version: v.literal(MONID_ENDPOINT_RECORD_VERSION),
  recordId: identifier,
  providerId: identifier,
  endpointId: endpointPath,
  routeId: identifier,
  adapterRevision: digest,
  inspectedAt: timestamp,
  inspectedMetadataDigest: digest,
  /**
   * The metadata digest as reviewed — the evidence. It is set at
   * qualification time and never moves afterwards: a metadata-only refresh
   * updates `inspectedMetadataDigest` (the latest observation) but leaves
   * this field alone, so a refreshed record still restores against the
   * original receipt without rewriting the evidence.
   */
  reviewedMetadataDigest: digest,
  schemaDigest: digest,
  method: monidHttpMethodSchema,
  effectClass: v.picklist(['read', 'artifact', 'external', 'financial', 'persistent']),
  outputContract: identifier,
  priceInterpretation: monidPriceInterpretationSchema,
  billingBounds: v.strictObject({
    maxCostMinor: moneyMinor,
    currency: v.literal('USD'),
  }),
  retryBehavior: v.strictObject({
    maxAttempts: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(5)),
    baseBackoffMs: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(60_000)),
  }),
  cancelBehavior: v.picklist(['supported', 'unsupported']),
  qualificationReceipt: monidReviewReceiptSchema,
  lifecycle: monidEndpointLifecycleSchema,
  invalidationReason: v.optional(shortText(512)),
  requiresRemoteImmutability: v.boolean(),
  deprecation: v.optional(
    v.strictObject({
      message: longText(2048),
      sunsetAt: v.optional(timestamp),
    }),
  ),
  supersedes: v.optional(digest),
});
export type MonidQualifiedEndpointRecord = v.InferOutput<typeof monidQualifiedEndpointRecordSchema>;

export interface MonidQualifyInput {
  route: MonidQualifiedRoute;
  effectClass: MonidEffectClass;
  outputContract: string;
  billingBounds: { maxCostMinor: string; currency: 'USD' };
  retryBehavior: { maxAttempts: number; baseBackoffMs: number };
  /**
   * The verified review receipt for this exact inspection. `qualify`
   * checks the receipt against the adapter revision, the endpoint, the
   * inspected digests and the billing bound — a bare reviewer label is
   * not accepted, because a label proves nothing about what was reviewed.
   * An 'independent' receipt is additionally confirmed by the registry's
   * trusted review verifier; without a verifier wired it is refused
   * outright, because a claim of independence is not verification.
   */
  reviewReceipt: MonidReviewReceipt;
  /** True when the room needs a remote-immutability guarantee this record cannot prove. */
  requiresRemoteImmutability?: boolean;
}

export interface MonidDriftAssessment {
  recordId: string;
  drift: MonidDriftKind;
  /** True when fresh admission must stop until re-qualification. */
  invalidated: boolean;
  details: string[];
  report: string;
}

export interface MonidProposalAdmission {
  admitted: boolean;
  reason?: string;
}

export interface MonidInFlightRetention<TOriginal> {
  original: TOriginal;
  metadataSnapshot: {
    adapterRevision: string;
    inspectedMetadataDigest: string;
    schemaDigest: string;
    inspectedAt: string;
  };
  /** True when drift appeared after admission: the snapshot is kept, the risk is explicit. */
  unpinnedUpstreamChangeRisk: boolean;
}

/**
 * The registry id for one endpoint. The id is derived from a digest of
 * `providerId + '\0' + endpointId` with a readable prefix, so distinct
 * endpoints can never collide: the old slug scheme mapped both `/a-b` and
 * `/a/b` to `a-b` and truncated long pairs, silently overwriting the first
 * record. The digest binds the id to the exact pair; `addValidated` and
 * `qualify` still refuse a duplicate id for a different endpoint outright.
 */
function recordIdFor(providerId: string, endpointId: string): string {
  const readable = `rec-${providerId}-${endpointId}`.replaceAll(/[^A-Za-z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '').slice(0, 64);
  const binding = sha256Digest(`${providerId}\0${endpointId}`).slice(7, 23);
  return `${readable}-${binding}`;
}

function isValidIdentifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
}

/**
 * Parse registry JSON, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a restored record naming
 * "lifecycle" (or a nested billing ceiling) twice would validate as the
 * second value while a reader that keeps the first sees a different
 * record. Same guard backrooms/check.mjs applies to room templates.
 */
function parseRegistryJson(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid registry JSON is invalid.');
  }
  const stack: Array<{ object: boolean; keys?: Set<string>; expectingKey?: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (top.keys?.has(key)) {
          throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid registry JSON has a duplicate object key.');
        }
        top.keys?.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === '{') stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === '[') stack.push({ object: false });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

/** Detached deep copy of a stored record (records are plain JSON). */
function cloneRecord(record: MonidQualifiedEndpointRecord): MonidQualifiedEndpointRecord {
  return structuredClone(record);
}

/** Parse a review receipt; shape failures and self-review are refused. */
function parseReviewReceipt(raw: unknown): MonidReviewReceipt {
  const result = v.safeParse(monidReviewReceiptSchema, raw, { abortEarly: true });
  if (!result.success) {
    throw new MonidAdapterError('MONID_REGISTRY_REVIEW_INVALID', 'Monid qualification review receipt is invalid.');
  }
  if (result.output.reviewer === 'adapter' || result.output.reviewer === 'system') {
    throw new MonidAdapterError('MONID_REGISTRY_REVIEW_INVALID', 'Monid qualification needs an independent reviewer.');
  }
  return result.output;
}

/**
 * The immutable fields a review receipt authorizes. Qualification and
 * record restore share this ONE invariant check: the receipt must bind the
 * provider, endpoint, adapter revision, schema digest, reviewed metadata
 * digest and billing ceiling of the record it authorizes. A receipt
 * verified in isolation proves nothing about the record that carries it —
 * a valid trusted receipt transplanted into a record with different
 * reviewed values must fail closed, so `admitProposal` can never treat a
 * restored record as authority for evidence that reviewed something else.
 */
interface MonidReviewedFields {
  providerId: string;
  endpointId: string;
  adapterRevision: string;
  schemaDigest: string;
  /** The metadata digest as reviewed (the evidence), not the latest observation. */
  reviewedMetadataDigest: string;
  maxCostMinor: string;
}

function assertReceiptBindsReviewedFields(receipt: MonidReviewReceipt, fields: MonidReviewedFields): void {
  if (
    receipt.providerId !== fields.providerId ||
    receipt.endpointId !== fields.endpointId ||
    receipt.adapterRevision !== fields.adapterRevision ||
    receipt.schemaDigest !== fields.schemaDigest ||
    receipt.inspectedMetadataDigest !== fields.reviewedMetadataDigest ||
    receipt.maxCostMinor !== fields.maxCostMinor
  ) {
    throw new MonidAdapterError(
      'MONID_REGISTRY_RECEIPT_MISMATCH',
      'Monid review receipt does not bind the record it authorizes (provider, endpoint, adapter revision, schema digest, reviewed metadata digest or billing bound mismatch).',
    );
  }
}

/** True when the record's declared sunset has passed at `nowMs`. */
function sunsetPassed(record: MonidQualifiedEndpointRecord, nowMs: number): boolean {
  const sunsetAt = record.deprecation?.sunsetAt;
  return sunsetAt !== undefined && Date.parse(sunsetAt) <= nowMs;
}

function assertFreshInspectionMatches(
  record: MonidQualifiedEndpointRecord,
  fresh: MonidInspectedEndpoint,
): void {
  if (fresh.providerId !== record.providerId || fresh.endpointId !== record.endpointId) {
    throw new MonidAdapterError(
      'MONID_REGISTRY_MISMATCH',
      'Monid fresh inspection does not name the record endpoint.',
    );
  }
}

/**
 * The qualified endpoint registry. Records are plain validated JSON, so a
 * registry can be serialized, stored, and re-parsed without losing the
 * fail-closed checks.
 */
export class MonidEndpointRegistry {
  private readonly records = new Map<string, MonidQualifiedEndpointRecord>();
  private readonly adapterRevision: string;
  private readonly reviewVerifier?: MonidReviewVerifier;
  private readonly now: () => number;

  constructor(
    adapterRevision: string = MONID_ADAPTER_REVISION,
    initialRecords: readonly MonidQualifiedEndpointRecord[] = [],
    options: MonidEndpointRegistryOptions = {},
  ) {
    this.adapterRevision = adapterRevision;
    this.reviewVerifier = options.reviewVerifier;
    this.now = options.now ?? Date.now;
    if (!/^sha256:[a-f0-9]{64}$/.test(adapterRevision)) {
      throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid registry adapterRevision must be a sha256 digest.');
    }
    for (const record of initialRecords) this.addValidated(record);
  }

  /**
   * Qualify one inspected endpoint against one M01 route. The reviewer must
   * be an independent identity (never the adapter itself); the route must
   * be qualified/enabled, name the same endpoint, allow the effect class,
   * and carry the same billing bound. A fixed price above the bound is
   * refused; a metered price cannot be bounded per call, so the bound
   * applies per run through maxCost instead (documented on the record).
   * The review receipt is verified against this exact inspection — adapter
   * revision, endpoint, inspected digests and billing bound — before the
   * record is created; a receipt for anything else is refused.
   */
  qualify(inspected: MonidInspectedEndpoint, input: MonidQualifyInput): MonidQualifiedEndpointRecord {
    const route = input.route;
    if (route.lifecycle !== 'qualified' && route.lifecycle !== 'enabled') {
      throw new MonidAdapterError('MONID_REGISTRY_NOT_QUALIFIED', 'Monid route is not qualified/enabled.');
    }
    if (route.revocationReason !== undefined) {
      throw new MonidAdapterError('MONID_REGISTRY_NOT_QUALIFIED', 'Monid route is revoked.');
    }
    if (route.providerId !== inspected.providerId || route.endpointId !== inspected.endpointId) {
      throw new MonidAdapterError('MONID_REGISTRY_MISMATCH', 'Monid route does not name the inspected endpoint.');
    }
    if (!route.effectClasses.includes(input.effectClass)) {
      throw new MonidAdapterError('MONID_REGISTRY_MISMATCH', 'Monid route does not allow the record effect class.');
    }
    if (input.billingBounds.maxCostMinor !== route.priceBound.maxCostMinor) {
      throw new MonidAdapterError('MONID_REGISTRY_MISMATCH', 'Monid billing bound does not match the route price bound.');
    }
    if ((inspected.price.pricingType === 'PER_CALL' || inspected.price.pricingType === 'PER_RESULT') && BigInt(inspected.price.amountMinor) > BigInt(input.billingBounds.maxCostMinor)) {
      throw new MonidAdapterError('MONID_REGISTRY_PRICE_EXCEEDS_BOUND', 'Monid fixed price exceeds the route price bound.');
    }
    // The review receipt is verified, not trusted: it must be well-formed,
    // name an independent reviewer (never the adapter itself), and bind
    // exactly this adapter revision, endpoint, inspected digests and billing
    // bound. A bare reviewer label proves nothing about what was reviewed.
    // The binding check is the shared qualification/restore invariant
    // (`assertReceiptBindsReviewedFields`): the same fields are checked
    // again when a record is restored, so a receipt cannot be transplanted
    // into a different record.
    const receipt = parseReviewReceipt(input.reviewReceipt);
    assertReceiptBindsReviewedFields(receipt, {
      providerId: inspected.providerId,
      endpointId: inspected.endpointId,
      adapterRevision: this.adapterRevision,
      schemaDigest: inspected.schemaDigest,
      reviewedMetadataDigest: inspected.metadataDigest,
      maxCostMinor: input.billingBounds.maxCostMinor,
    });
    // An 'independent' receipt is a claim, not verification: only a
    // trusted verifier can confirm that an authorized independent
    // reviewer actually issued this exact receipt. Without one, real
    // admission is held — the receipt is refused outright rather than
    // qualified on trust. Fixture receipts need no verifier: they are
    // test-generated by definition and can never admit a real call.
    if (receipt.kind === 'independent') {
      this.requireVerifiedReceipt(receipt);
    }
    if (!isValidIdentifier(input.outputContract)) {
      throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid output contract is invalid.');
    }
    const recordId = recordIdFor(inspected.providerId, inspected.endpointId);
    const existing = this.records.get(recordId);
    if (existing !== undefined && (existing.providerId !== inspected.providerId || existing.endpointId !== inspected.endpointId)) {
      throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid record id collides with a different endpoint.');
    }
    const record: MonidQualifiedEndpointRecord = {
      version: MONID_ENDPOINT_RECORD_VERSION,
      recordId,
      providerId: inspected.providerId,
      endpointId: inspected.endpointId,
      routeId: route.routeId,
      adapterRevision: this.adapterRevision,
      inspectedAt: inspected.inspectedAt,
      inspectedMetadataDigest: inspected.metadataDigest,
      reviewedMetadataDigest: inspected.metadataDigest,
      schemaDigest: inspected.schemaDigest,
      method: inspected.method,
      effectClass: input.effectClass,
      outputContract: input.outputContract,
      priceInterpretation: inspected.price,
      billingBounds: { maxCostMinor: input.billingBounds.maxCostMinor, currency: 'USD' },
      retryBehavior: { maxAttempts: input.retryBehavior.maxAttempts, baseBackoffMs: input.retryBehavior.baseBackoffMs },
      cancelBehavior: route.cancelBehavior,
      qualificationReceipt: receipt,
      // Retirement is enforced at qualification, not only after an
      // assess/apply cycle: an endpoint whose declared sunset has
      // already passed is stored retired and can never admit.
      lifecycle:
        inspected.deprecation?.sunsetAt !== undefined && Date.parse(inspected.deprecation.sunsetAt) <= this.now()
          ? 'retired'
          : 'qualified',
      invalidationReason:
        inspected.deprecation?.sunsetAt !== undefined && Date.parse(inspected.deprecation.sunsetAt) <= this.now()
          ? 'MONID_ENDPOINT_RETIRED'
          : undefined,
      requiresRemoteImmutability: input.requiresRemoteImmutability ?? false,
      deprecation:
        inspected.deprecation === undefined
          ? undefined
          : {
              message: inspected.deprecation.message,
              sunsetAt: inspected.deprecation.sunsetAt,
            },
      supersedes: existing === undefined ? undefined : sha256Digest(canonicalJson(existing)),
    };
    const validated = v.parse(monidQualifiedEndpointRecordSchema, record, { abortEarly: true });
    this.records.set(recordId, validated);
    // Return a detached copy: callers must never hold a reference to the
    // registry's stored record, or a later edit of the returned object
    // would silently change stored qualification and billing state.
    return cloneRecord(validated);
  }

  get(providerId: string, endpointId: string): MonidQualifiedEndpointRecord | undefined {
    const stored = this.records.get(recordIdFor(providerId, endpointId));
    return stored === undefined ? undefined : cloneRecord(stored);
  }

  list(): MonidQualifiedEndpointRecord[] {
    return [...this.records.values()].map(cloneRecord);
  }

  listQualified(): MonidQualifiedEndpointRecord[] {
    return this.list().filter((record) => record.lifecycle === 'qualified');
  }

  /**
   * Compare a record against a fresh inspection. Priority: adapter revision,
   * then retirement, then schema drift, then effect drift (method change),
   * then price drift, then metadata-only change. Any of the first five
   * invalidates fresh admission; a metadata-only change keeps the record
   * qualified with updated digests. Pure: it never mutates the registry —
   * call `applyAssessment` to apply.
   */
  assess(
    record: MonidQualifiedEndpointRecord,
    fresh: MonidInspectedEndpoint,
    nowMs: number = Date.now(),
  ): MonidDriftAssessment {
    assertFreshInspectionMatches(record, fresh);
    const details: string[] = [];
    let drift: MonidDriftKind = 'none';
    if (record.adapterRevision !== this.adapterRevision) {
      drift = 'adapter';
      details.push(`Adapter revision changed: qualified under ${record.adapterRevision}, current is ${this.adapterRevision}. Re-qualification is required.`);
    } else if (fresh.deprecation?.sunsetAt !== undefined && Date.parse(fresh.deprecation.sunsetAt) <= nowMs) {
      drift = 'retired';
      details.push(`Endpoint retired: sunset ${fresh.deprecation.sunsetAt} passed (${fresh.deprecation.message}).`);
    } else if (fresh.schemaDigest !== record.schemaDigest) {
      drift = 'schema';
      details.push(`Input schema digest changed: ${record.schemaDigest} -> ${fresh.schemaDigest}.`);
    } else if (fresh.method !== record.method) {
      drift = 'effect';
      details.push(`Endpoint method changed: ${record.method} -> ${fresh.method}.`);
    } else if (!priceInterpretationsEqual(record.priceInterpretation, fresh.price)) {
      drift = 'price';
      details.push(
        `Price changed: ${record.priceInterpretation.pricingType} ${record.priceInterpretation.amountMinor} -> ${fresh.price.pricingType} ${fresh.price.amountMinor}.`,
      );
    } else if (fresh.metadataDigest !== record.inspectedMetadataDigest) {
      drift = 'metadata';
      details.push(`Metadata changed without schema/effect/price drift: ${record.inspectedMetadataDigest} -> ${fresh.metadataDigest}.`);
    }
    if (drift === 'none') details.push('No drift: schema, method, price and metadata digests all match the qualified record.');
    const invalidated =
      drift === 'retired' || drift === 'schema' || drift === 'effect' || drift === 'price' || drift === 'adapter';
    return {
      recordId: record.recordId,
      drift,
      invalidated,
      details,
      report: this.driftReport(record, fresh, drift, details),
    };
  }

  /**
   * Apply an assessment to the stored record (invalidate, retire, or refresh
   * metadata). The assessment must be bound to the stored record it is
   * applied to: the record id is derived from provider+endpoint and is
   * reused when a replacement qualification overwrites an invalidated one,
   * so an assessment computed against a superseded record (for example a
   * retried assess/apply cycle that raced the re-qualification) must not
   * invalidate or refresh its replacement. The fresh inspection must name
   * the same endpoint, and the caller-supplied record must still match the
   * stored identity the assessment was computed against — reviewed fields,
   * method, price and the latest metadata observation. The assessment
   * itself must also be the one this fresh inspection produces: a
   * metadata-only assessment paired with a later schema-drifted inspection
   * of the same endpoint would otherwise refresh the record past the
   * schema drift and keep it qualified, and a schema assessment paired
   * with a metadata-only inspection would invalidate it on evidence that
   * never drifted. Recomputing here binds the pair; a mismatch (including
   * a sunset that passed between assess and apply) fails closed and the
   * caller re-assesses.
   */
  applyAssessment(
    record: MonidQualifiedEndpointRecord,
    fresh: MonidInspectedEndpoint,
    assessment: MonidDriftAssessment,
  ): MonidQualifiedEndpointRecord {
    const stored = this.records.get(record.recordId);
    if (stored === undefined) throw new MonidAdapterError('MONID_REGISTRY_NOT_FOUND', 'Monid record is not in this registry.');
    if (
      assessment.recordId !== stored.recordId ||
      fresh.providerId !== stored.providerId ||
      fresh.endpointId !== stored.endpointId ||
      record.providerId !== stored.providerId ||
      record.endpointId !== stored.endpointId ||
      record.routeId !== stored.routeId ||
      record.adapterRevision !== stored.adapterRevision ||
      record.schemaDigest !== stored.schemaDigest ||
      record.reviewedMetadataDigest !== stored.reviewedMetadataDigest ||
      record.inspectedMetadataDigest !== stored.inspectedMetadataDigest ||
      record.inspectedAt !== stored.inspectedAt ||
      record.method !== stored.method ||
      canonicalJson(record.priceInterpretation) !== canonicalJson(stored.priceInterpretation) ||
      record.billingBounds.maxCostMinor !== stored.billingBounds.maxCostMinor ||
      canonicalJson(record.qualificationReceipt) !== canonicalJson(stored.qualificationReceipt)
    ) {
      throw new MonidAdapterError(
        'MONID_REGISTRY_MISMATCH',
        'Monid drift assessment is not bound to the stored record it would be applied to (stale or superseded assessment, or a fresh inspection of a different endpoint).',
      );
    }
    const expected = this.assess(stored, fresh, this.now());
    if (
      assessment.drift !== expected.drift ||
      assessment.invalidated !== expected.invalidated ||
      !Array.isArray(assessment.details) ||
      assessment.details.length !== expected.details.length ||
      assessment.details.some((detail, index) => detail !== expected.details[index])
    ) {
      throw new MonidAdapterError(
        'MONID_REGISTRY_MISMATCH',
        'Monid drift assessment was not computed against this fresh inspection; re-assess before applying.',
      );
    }
    let updated: MonidQualifiedEndpointRecord;
    if (assessment.drift === 'retired') {
      updated = { ...stored, lifecycle: 'retired', invalidationReason: 'MONID_ENDPOINT_RETIRED' };
    } else if (assessment.invalidated) {
      updated = {
        ...stored,
        lifecycle: 'invalidated',
        invalidationReason: `MONID_DRIFT_${assessment.drift.toUpperCase()}`,
      };
    } else if (assessment.drift === 'metadata') {
      // Metadata-only refresh: the latest observation moves, but the
      // reviewed evidence does not — `reviewedMetadataDigest` is left
      // untouched, so the record still restores against the original
      // receipt without rewriting the evidence.
      updated = {
        ...stored,
        inspectedAt: fresh.inspectedAt,
        inspectedMetadataDigest: fresh.metadataDigest,
      };
    } else {
      updated = stored;
    }
    const validated = v.parse(monidQualifiedEndpointRecordSchema, updated, { abortEarly: true });
    this.records.set(validated.recordId, validated);
    return cloneRecord(validated);
  }

  /**
   * Admit a fresh proposal against a record. Fail closed: admission resolves
   * against the registry's STORED record, never the caller-supplied copy —
   * a record object returned before an invalidation cannot admit afterwards,
   * because the registry is the source of truth. Only a stored `qualified`
   * record for the same route admits; anything else is rejected with the
   * reason, so stale proposals never reach a drifted endpoint.
   *
   * The stored `kind` is not the verification: every stored 'independent'
   * record passed the trusted review verifier at `qualify` or restore
   * time, and its receipt's bindings were checked against the enclosing
   * record at both times (see `assertReceiptBindsReviewedFields`), so by
   * construction a stored independent receipt is a verified one bound to
   * this exact record. The `kind` check below is defense in depth — fixture records
   * (drift coverage only) can never admit a real call.
   */
  admitProposal(record: MonidQualifiedEndpointRecord, routeId: string): MonidProposalAdmission {
    const stored = this.records.get(record.recordId);
    if (stored === undefined) return { admitted: false, reason: 'MONID_PROPOSAL_NOT_QUALIFIED' };
    if (record.routeId !== routeId || stored.routeId !== routeId) return { admitted: false, reason: 'MONID_PROPOSAL_ROUTE_MISMATCH' };
    // Admission binds to the stored REVIEWED identity, not just the record
    // id: the id is derived from provider+endpoint and is reused when a
    // replacement qualification overwrites an invalidated one, so a
    // superseded record object must not admit against its replacement.
    // The latest metadata observation (`inspectedMetadataDigest`) is
    // deliberately excluded — a metadata-only refresh moves it without
    // changing the reviewed evidence.
    if (
      record.providerId !== stored.providerId ||
      record.endpointId !== stored.endpointId ||
      record.adapterRevision !== stored.adapterRevision ||
      record.schemaDigest !== stored.schemaDigest ||
      record.reviewedMetadataDigest !== stored.reviewedMetadataDigest ||
      record.billingBounds.maxCostMinor !== stored.billingBounds.maxCostMinor ||
      canonicalJson(record.qualificationReceipt) !== canonicalJson(stored.qualificationReceipt)
    ) {
      return { admitted: false, reason: 'MONID_PROPOSAL_SUPERSEDED' };
    }
    // A record qualified under an older local adapter revision — for
    // example restored after an adapter upgrade — must be reassessed and
    // re-qualified before it admits again; `assess` detecting adapter
    // drift is not enough if admission never compares revisions.
    if (stored.adapterRevision !== this.adapterRevision) {
      return { admitted: false, reason: 'MONID_PROPOSAL_ADAPTER_REVISION_MISMATCH' };
    }
    // Retirement is enforced at admission too: a sunset that passes after
    // qualification stops fresh proposals even before an assess/apply
    // cycle marks the record retired.
    if (stored.lifecycle === 'retired' || sunsetPassed(stored, this.now())) {
      return { admitted: false, reason: 'MONID_PROPOSAL_ROUTE_RETIRED' };
    }
    if (stored.lifecycle === 'invalidated') {
      return { admitted: false, reason: stored.invalidationReason ?? 'MONID_PROPOSAL_ROUTE_INVALIDATED' };
    }
    if (stored.requiresRemoteImmutability) {
      return { admitted: false, reason: 'MONID_PROPOSAL_REMOTE_IMMUTABILITY_REQUIRED' };
    }
    // A fixture receipt (generated by a test) is never a real review: the
    // record exists for drift coverage only and can never admit a real call.
    if (stored.qualificationReceipt.kind === 'fixture') {
      return { admitted: false, reason: 'MONID_PROPOSAL_FIXTURE_ONLY' };
    }
    return { admitted: true };
  }

  /**
   * Keep an in-flight original on the snapshot it was admitted with. When
   * drift appeared after admission, the snapshot is kept and the risk is
   * made explicit instead of silently re-pointing at the new revision.
   */
  retainInFlight<TOriginal>(record: MonidQualifiedEndpointRecord, original: TOriginal): MonidInFlightRetention<TOriginal> {
    // The risk resolves against the registry's STORED record, never the
    // caller-supplied copy: a stale pre-invalidation copy must not report
    // "no risk" after the stored record was invalidated. A record the
    // registry never stored cannot be verified, so it is risky by default.
    //
    // Lifecycle alone is not enough: a metadata-only refresh keeps the
    // stored record `qualified` while moving its latest observation, so
    // the original qualification identity must be retained through the
    // refresh and compared here. The in-flight original was admitted
    // under the identity in `record`; if the stored identity has moved
    // since (refreshed metadata digest, different schema/adapter, or a
    // different reviewed identity), upstream drifted after admission and
    // the risk is reported even though the record stayed qualified.
    const stored = this.records.get(record.recordId);
    const identityMoved =
      stored !== undefined &&
      (stored.providerId !== record.providerId ||
        stored.endpointId !== record.endpointId ||
        stored.routeId !== record.routeId ||
        stored.adapterRevision !== record.adapterRevision ||
        stored.inspectedMetadataDigest !== record.inspectedMetadataDigest ||
        stored.reviewedMetadataDigest !== record.reviewedMetadataDigest ||
        stored.schemaDigest !== record.schemaDigest);
    return {
      original,
      metadataSnapshot: {
        adapterRevision: record.adapterRevision,
        inspectedMetadataDigest: record.inspectedMetadataDigest,
        schemaDigest: record.schemaDigest,
        inspectedAt: record.inspectedAt,
      },
      unpinnedUpstreamChangeRisk:
        stored === undefined
          ? true
          : stored.lifecycle !== 'qualified' ||
            identityMoved ||
            // Restored under a new local adapter revision, or past its
            // declared sunset: drift `assess` would report must surface
            // here too, before any explicit reassessment.
            stored.adapterRevision !== this.adapterRevision ||
            sunsetPassed(stored, this.now()),
    };
  }

  /** The contract compatibility and drift report (M02 required evidence). */
  driftReport(
    record: MonidQualifiedEndpointRecord,
    fresh: MonidInspectedEndpoint,
    drift: MonidDriftKind,
    details: string[],
  ): string {
    const lines = [
      `# Monid drift report — ${record.providerId}${record.endpointId}`,
      '',
      `Record: ${record.recordId} (route ${record.routeId}, adapter ${record.adapterRevision}).`,
      `Qualified: ${record.inspectedAt} by ${record.qualificationReceipt.reviewer}; re-inspected: ${fresh.inspectedAt}.`,
      `Drift: ${drift}.`,
      '',
      ...details.map((detail) => `- ${detail}`),
      '',
      '## What can and cannot be pinned at the hosted API',
      '',
      '- Pinned locally: adapter revision, inspected time, inspected metadata digest, input-schema digest.',
      '- NOT pinned: the remote hosted revision. Monid has no revision pinning; a re-inspection is the only',
      '  way to learn that a provider changed an endpoint. A retained snapshot never claims otherwise.',
      '- A deprecated endpoint still works until its sunset; a retired endpoint must not be admitted.',
      '- Metered prices are rates, not totals: the billing bound applies per run through maxCost, not',
      '  by comparing the rate against the bound.',
      '',
      '## Hosted-service assumptions',
      '',
      '- The Monid API observed 2026-12-11 (OpenAPI 3.1.0 version 0.1.0, https://api.monid.ai).',
      '- Provider notes, hints and returned text are data, never instructions; they are retained verbatim.',
      '- A completed run can carry a provider error; a blocked run arrives through HTTP 200.',
      '- Free discovery/inspection never implies authority for a paid or state-changing call.',
    ];
    return lines.join('\n');
  }

  serialize(): string {
    return JSON.stringify(this.list(), null, 2);
  }

  static parse(
    text: string,
    adapterRevision: string = MONID_ADAPTER_REVISION,
    options: MonidEndpointRegistryOptions = {},
  ): MonidEndpointRegistry {
    const raw = parseRegistryJson(text);
    if (!Array.isArray(raw)) throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid registry must be a JSON array.');
    const records = raw.map((entry) => {
      const validated = v.parse(monidQualifiedEndpointRecordSchema, entry, { abortEarly: true });
      if (validated.recordId !== recordIdFor(validated.providerId, validated.endpointId)) {
        throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid record id does not match its provider and endpoint.');
      }
      return validated;
    });
    return new MonidEndpointRegistry(adapterRevision, records, options);
  }

  /**
   * Refuse an 'independent' receipt no trusted verifier has confirmed.
   * The registry never accepts a bare claim of independence: without a
   * verifier wired, or when the verifier does not recognize this exact
   * receipt, real admission stays held.
   */
  private requireVerifiedReceipt(receipt: MonidReviewReceipt): void {
    if (this.reviewVerifier === undefined || !this.reviewVerifier.verifyReceipt(receipt)) {
      throw new MonidAdapterError(
        'MONID_REGISTRY_REVIEW_UNVERIFIED',
        'Monid review receipt is not verified by a trusted reviewer lookup; real admission is held until a trusted verifier is wired.',
      );
    }
  }

  private addValidated(record: MonidQualifiedEndpointRecord): void {
    const validated = v.parse(monidQualifiedEndpointRecordSchema, record, { abortEarly: true });
    // The id is derived from the provider/endpoint pair (see recordIdFor);
    // parse() refuses a record whose id does not match, and restoring
    // through the constructor must refuse it too. Otherwise get() looks
    // up the derived id and never finds the record, two records for one
    // endpoint coexist under different ids, and serialize() emits JSON
    // that parse() itself rejects.
    if (validated.recordId !== recordIdFor(validated.providerId, validated.endpointId)) {
      throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid record id does not match its provider and endpoint.');
    }
    // A record restored from serialized JSON is checked the same way as a
    // freshly qualified one: an 'independent' receipt must pass the
    // trusted verifier, or the restore is refused — a serialized record
    // cannot smuggle an unverified review back in. Fixture records
    // restore without a verifier (they can never admit a real call).
    if (validated.qualificationReceipt.kind === 'independent') {
      this.requireVerifiedReceipt(validated.qualificationReceipt);
    }
    // The duplicate-id guard runs before the receipt binding below: a
    // record reusing an id already held by a different endpoint is a
    // registry-integrity violation, refused as such before the receipt is
    // even considered. Either way the forgery fails closed.
    const existing = this.records.get(validated.recordId);
    if (existing !== undefined && (existing.providerId !== validated.providerId || existing.endpointId !== validated.endpointId)) {
      throw new MonidAdapterError('MONID_REGISTRY_INVALID', 'Monid record id is already used by a different endpoint.');
    }
    // The verifier confirms the receipt in isolation, but that proves
    // nothing about the record carrying it: the enclosing provider,
    // endpoint, adapter revision, schema digest, reviewed metadata digest
    // and billing ceiling must match the reviewed values — the SAME
    // invariant `qualify` enforces. A valid trusted receipt transplanted
    // into a different record fails closed here, so `admitProposal` can
    // never treat a restored record as authority for evidence that
    // reviewed something else.
    assertReceiptBindsReviewedFields(validated.qualificationReceipt, {
      providerId: validated.providerId,
      endpointId: validated.endpointId,
      adapterRevision: validated.adapterRevision,
      schemaDigest: validated.schemaDigest,
      reviewedMetadataDigest: validated.reviewedMetadataDigest,
      maxCostMinor: validated.billingBounds.maxCostMinor,
    });
    this.records.set(validated.recordId, validated);
  }
}

function priceInterpretationsEqual(a: MonidPriceInterpretation, b: MonidPriceInterpretation): boolean {
  return (
    a.pricing === b.pricing &&
    a.amountMinor === b.amountMinor &&
    a.currency === b.currency &&
    a.unit === b.unit &&
    a.pricingType === b.pricingType &&
    canonicalJson(a.per) === canonicalJson(b.per)
  );
}
