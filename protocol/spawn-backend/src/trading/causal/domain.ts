import { z } from "zod";
import { hash, canonical } from "../../common";
export { canonical };

export const VERSION = "causal-research.v1";
export const LIMITS = {
  bytes: 16 * 1024 * 1024,
  records: 4096,
  lineage: 32,
  samples: 32,
  decisions: 64,
  cells: 48,
  ratioDigits: 30,
  ratioBits: 2048,
  derivationWork: 20000000,
} as const;
const time = z.number().int().nonnegative().max(8e15);
// Identifiers and evidence text must contain visible characters: a value
// of only blank rendering (zero-width, Braille blank, NEL, control, format
// controls or lone combining marks) passes min(1) while naming no chain,
// mint, record or claim, and distinct blank values render as the same
// empty label.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\p{Cf}\p{Mn}\p{Me}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
export const hasVisibleText = (value: string) =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;
const id = z
  .string()
  .min(1)
  .max(160)
  .refine(hasVisibleText, "Must contain visible text");
export const assetSchema = z
  .object({
    chain: id,
    mint: id,
    token_program: id,
    decimals: z.number().int().min(0).max(18),
    issuer: z.object({ issuer_id: id, instrument_id: id }).strict().nullable(),
  })
  .strict()
  .refine((v) => v.mint !== v.token_program, "Asset mint must differ from token_program");
export type Asset = z.infer<typeof assetSchema>;
const ratio = z
  .object({
    numerator: z.string().regex(/^[1-9][0-9]{0,29}$/),
    denominator: z.string().regex(/^[1-9][0-9]{0,29}$/),
  })
  .strict();
const common = {
  id,
  lineage: id,
  parent: id.nullable(),
  event_at_ms: time,
  available_at_ms: time,
  expires_at_ms: time,
};
export const recordSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...common,
      kind: z.literal("mark"),
      asset: assetSchema,
      price: ratio,
      multiplier: ratio,
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal("policy"),
      source: id,
      permitted: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal("mapping"),
      asset: assetSchema,
      confirmed: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal("evidence"),
      asset: assetSchema,
      claim_group: id,
      source: id,
      text: z.string().max(2048).refine(hasVisibleText, "Must contain visible text"),
      direction: z
        .union([z.literal(-1), z.literal(0), z.literal(1)])
        .nullable(),
      origin: id.nullable(),
      independence_group: id.nullable(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal("flow"),
      asset: assetSchema,
      flow_bps: z.number().int().min(-10000).max(10000),
      liquidity_bps: z.number().int().min(0).max(10000),
      data_cost_usdc_micros: z.string().regex(/^[0-9]{1,12}$/),
    })
    .strict(),
]);
export type Record = z.infer<typeof recordSchema>;
const executionSchema = z
  .object({
    decision_at_ms: time,
    event_at_ms: time,
    available_at_ms: time,
    expires_at_ms: time,
    quote_observed_at_ms: time,
    quote_expires_at_ms: time,
    stock_evidence_expires_at_ms: time,
    execution_available: z.boolean(),
    base_price: ratio,
    quote_price: ratio,
    base_multiplier: ratio,
    quote_multiplier: ratio,
    trading_fee_bps: z.number().int().min(0).max(500),
    execution_fee_quote_raw: z.string().regex(/^[0-9]{1,12}$/),
  })
  .strict();
export const datasetSchema = z
  .object({
    schema_version: z.literal(1),
    classification: z.enum(["authored_synthetic", "historical", "unverified"]),
    fixture: id.nullable(),
    source_version: id,
    permissions: z.string().max(1024),
    assets: z.tuple([assetSchema, assetSchema]),
    conditions: z
      .object({
        spread_bps: z.number().int().min(0).max(200),
        impact_bps: z.number().int().min(0).max(200),
        trading_fee_bps: z.number().int().min(0).max(500),
        execution_fee_quote_raw: z.string().regex(/^[0-9]{1,12}$/),
        quote_lifetime_ms: z.number().int().min(500).max(10000),
        stock_session_available: z.boolean(),
      })
      .strict(),
    records: z.array(recordSchema).max(LIMITS.records),
    execution_tape: z.array(executionSchema).max(576),
  })
  .strict()
  .refine((d) => {
    // validate() refuses a dataset whose two assets are one asset, whose
    // records repeat an id, become available before their event or expire
    // before they are available, name an asset outside the pinned pair,
    // or whose execution tape is acausal or repeats a decision key; a
    // serialized dataset must not parse into that shape either.
    const pinned = d.assets.map((a) => JSON.stringify(a));
    const recordIds = new Set(d.records.map((v) => v.id));
    const tapeKeys = new Set(
      d.execution_tape.map((v) => `${v.decision_at_ms}:${v.available_at_ms}`),
    );
    // validate() also walks every lineage chain: one root per lineage,
    // no fork (a parent has one child), the parent present with the
    // same kind/lineage/scope, available strictly before the child and
    // not after its event, no cycle, at most LIMITS.lineage long. A
    // serialized dataset must not parse into a chain validate() refuses.
    const byId = new Map(d.records.map((v) => [v.id, v]));
    const roots = new Set<string>();
    const parents = new Set<string>();
    const lineageConsistent = d.records.every((v) => {
      if (!v.parent) {
        if (roots.has(v.lineage)) return false;
        roots.add(v.lineage);
      } else {
        if (parents.has(v.parent)) return false;
        parents.add(v.parent);
      }
      const seen = new Set<string>();
      let cur: Record | undefined = v;
      while (cur) {
        if (seen.has(cur.id)) return false;
        seen.add(cur.id);
        if (seen.size > LIMITS.lineage) return false;
        const p: Record | undefined = cur.parent
          ? byId.get(cur.parent)
          : undefined;
        if (cur.parent && !p) return false;
        if (
          p &&
          (p.kind !== cur.kind ||
            p.lineage !== cur.lineage ||
            p.available_at_ms >= cur.available_at_ms ||
            p.event_at_ms > cur.event_at_ms ||
            JSON.stringify(scope(p)) !== JSON.stringify(scope(cur)))
        )
          return false;
        cur = p;
      }
      return true;
    });
    return (
      lineageConsistent &&
      pinned[0] !== pinned[1] &&
      recordIds.size === d.records.length &&
      d.records.every(
        (v) =>
          v.event_at_ms <= v.available_at_ms &&
          v.available_at_ms < v.expires_at_ms &&
          (!("asset" in v) || pinned.includes(JSON.stringify(v.asset))),
      ) &&
      tapeKeys.size === d.execution_tape.length &&
      d.execution_tape.every(
        (v) =>
          v.available_at_ms > v.decision_at_ms &&
          v.event_at_ms >= v.decision_at_ms &&
          v.event_at_ms <= v.available_at_ms &&
          v.expires_at_ms > v.available_at_ms &&
          v.quote_observed_at_ms <= v.available_at_ms &&
          v.quote_expires_at_ms > v.quote_observed_at_ms,
      )
    );
  });
export type Dataset = z.infer<typeof datasetSchema>;
const split = z
  .object({
    name: z.enum(["train", "calibration", "test"]),
    start_ms: time,
    end_ms: time,
    decisions: z.array(time).min(1).max(LIMITS.decisions),
  })
  .strict();
export const registrationObjectSchema = z
  .object({
    schema_version: z.literal(1),
    implementation_version: z.literal(VERSION),
    dataset_hash: id,
    assets: z.tuple([assetSchema, assetSchema]),
    estimator: z.literal("fixed-trailing-arithmetic-mean.v1"),
    fitting: z.literal("none"),
    trailing_offsets_ms: z
      .array(z.number().int().positive().max(86400000))
      .min(1)
      .max(LIMITS.samples),
    mark_max_age_ms: z.number().int().positive().max(60000),
    max_leg_skew_ms: z.number().int().nonnegative().max(60000),
    horizon_ms: z.number().int().nonnegative().max(60000),
    embargo_ms: z.number().int().nonnegative().max(60000),
    signal_delay_ms: z.number().int().positive().max(60000),
    initial_quote_raw: z.string().regex(/^[1-9][0-9]{0,17}$/),
    arms: z.tuple([
      z.literal("sentiment-flow"),
      z.literal("quote-residual"),
      z.literal("remove-corroboration"),
      z.literal("delayed-signal"),
    ]),
    stress: z.tuple([
      z.literal("fee1-delay500"),
      z.literal("fee1-delay2000"),
      z.literal("fee2-delay500"),
      z.literal("fee2-delay2000"),
    ]),
    splits: z.tuple([split, split, split]),
  })
  .strict();
// validate() refuses a registration whose splits are out of
// train/calibration/test order, whose decisions leave the split or its
// horizon tail, whose splits overlap inside the embargo, or whose
// trailing offsets repeat; the schema is the boundary for serialized
// registrations validate() has not seen, so it must refuse them too.
export const registrationSchema = registrationObjectSchema.refine((r) => {
  const names = ["train", "calibration", "test"];
  return (
    JSON.stringify(r.assets[0]) !== JSON.stringify(r.assets[1]) &&
    new Set(r.trailing_offsets_ms).size === r.trailing_offsets_ms.length &&
    r.splits.every(
      (s, i) =>
        s.name === names[i] &&
        s.start_ms < s.end_ms &&
        (i === 0 ||
          s.start_ms >= r.splits[i - 1].end_ms + r.embargo_ms + r.horizon_ms) &&
        s.decisions.every(
          (at, j) =>
            at >= s.start_ms &&
            at + r.horizon_ms < s.end_ms &&
            (j === 0 || at > s.decisions[j - 1]),
        ),
    )
  );
});
export type Registration = z.infer<typeof registrationSchema>;
export function fail(code: string): never {
  throw new Error(code);
}
export const digest = (value: unknown) => hash(canonical(value));

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  Symbol.toStringTag,
)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "length",
)!.get!;
const typedArraySet = typedArrayPrototype.set as (
  this: Uint8Array,
  array: ArrayLike<number>,
) => void;

function snapshotBytes(bytes: unknown, maxBytes: number): Uint8Array {
  let out: Uint8Array;
  try {
    if (typedArrayTag.call(bytes) !== "Uint8Array") fail("INPUT_BYTES_LIMIT");
    const length = typedArrayLength.call(bytes) as number;
    if (length > maxBytes) fail("INPUT_BYTES_LIMIT");
    out = new Uint8Array(length);
    typedArraySet.call(out, bytes as Uint8Array);
  } catch {
    fail("INPUT_BYTES_LIMIT");
  }
  return out;
}

export function parse<T>(bytes: Uint8Array, schema: z.ZodType<T>): T {
  const snapshot = snapshotBytes(bytes, LIMITS.bytes);
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(snapshot),
    );
  } catch {
    fail("INVALID_JSON");
  }
  const result = schema.safeParse(value);
  if (!result.success) fail("INVALID_SCHEMA");
  return result.data;
}
export function validate(d: Dataset, r: Registration) {
  if (r.dataset_hash !== digest(d) || digest(r.assets) !== digest(d.assets))
    fail("REGISTRATION_MISMATCH");
  if (digest(d.assets[0]) === digest(d.assets[1])) fail("ASSET_AMBIGUITY");
  const executionKeys = new Set<string>();
  for (const v of d.execution_tape) {
    const key = `${v.decision_at_ms}:${v.available_at_ms}`;
    if (
      executionKeys.has(key) ||
      v.available_at_ms <= v.decision_at_ms ||
      v.event_at_ms < v.decision_at_ms ||
      v.event_at_ms > v.available_at_ms ||
      v.expires_at_ms <= v.available_at_ms ||
      v.quote_observed_at_ms > v.available_at_ms ||
      v.quote_expires_at_ms <= v.quote_observed_at_ms
    )
      fail("EXECUTION_TAPE_AMBIGUITY");
    executionKeys.add(key);
  }
  if (new Set(r.trailing_offsets_ms).size !== r.trailing_offsets_ms.length)
    fail("DUPLICATE_SAMPLE");
  const ids = new Map<string, Record>(),
    children = new Set<string>();
  const pins = new Map<string, string>();
  for (const a of [
    ...d.assets,
    ...d.records
      .filter((v) => "asset" in v)
      .map((v) => (v as Extract<Record, { asset: Asset }>).asset),
  ]) {
    const key = `${a.chain}:${a.mint}`,
      pin = digest(a);
    if (pins.has(key) && pins.get(key) !== pin) fail("ASSET_AMBIGUITY");
    pins.set(key, pin);
    if (!d.assets.some((v) => digest(v) === pin)) fail("ASSET_SCOPE");
  }
  for (const v of d.records) {
    if (ids.has(v.id)) fail("DUPLICATE_RECORD");
    if (
      v.event_at_ms > v.available_at_ms ||
      v.expires_at_ms <= v.available_at_ms
    )
      fail("RECORD_TIMING");
    ids.set(v.id, v);
  }
  const roots = new Set<string>();
  for (const v of d.records) {
    if (!v.parent) {
      if (roots.has(v.lineage)) fail("LINEAGE_FORK");
      roots.add(v.lineage);
    }
    const seen = new Set<string>();
    let cur: Record | undefined = v;
    while (cur) {
      if (seen.has(cur.id)) fail("LINEAGE_CYCLE");
      seen.add(cur.id);
      if (seen.size > LIMITS.lineage) fail("LINEAGE_LIMIT");
      const p: Record | undefined = cur.parent
        ? ids.get(cur.parent)
        : undefined;
      if (cur.parent && !p) fail("LINEAGE_PARENT_MISSING");
      if (
        p &&
        (p.kind !== cur.kind ||
          p.lineage !== cur.lineage ||
          p.available_at_ms >= cur.available_at_ms ||
          p.event_at_ms > cur.event_at_ms ||
          digest(scope(p)) !== digest(scope(cur)))
      )
        fail("LINEAGE_PARENT_MISMATCH");
      cur = p;
    }
    if (v.parent) {
      if (children.has(v.parent)) fail("LINEAGE_FORK");
      children.add(v.parent);
    }
  }
  if (
    d.records.length *
      (r.trailing_offsets_ms.length + 1) *
      r.splits.reduce((n, s) => n + s.decisions.length, 0) *
      r.arms.length *
      r.stress.length >
    LIMITS.derivationWork
  )
    fail("DERIVATION_WORK_LIMIT");
  if (r.arms.length * r.stress.length * r.splits.length > LIMITS.cells)
    fail("CELL_LIMIT");
  const names = ["train", "calibration", "test"];
  for (let i = 0; i < r.splits.length; i++) {
    const s = r.splits[i];
    if (
      s.name !== names[i] ||
      s.start_ms >= s.end_ms ||
      (i && s.start_ms < r.splits[i - 1].end_ms + r.embargo_ms + r.horizon_ms)
    )
      fail("SPLIT_OVERLAP_OR_EMBARGO");
    if (
      s.decisions.some(
        (t, j) =>
          t < s.start_ms ||
          t + r.horizon_ms >= s.end_ms ||
          (j > 0 && t <= s.decisions[j - 1]),
      )
    )
      fail("DECISION_SCHEDULE");
  }
  const groups = new Map<string, string>();
  for (const v of d.records.filter((v) => v.kind === "evidence")) {
    const s = r.splits.find(
      (s) => v.event_at_ms >= s.start_ms && v.event_at_ms < s.end_ms,
    );
    const key = (v as Extract<Record, { kind: "evidence" }>).claim_group;
    if (s && groups.has(key) && groups.get(key) !== s.name)
      fail("CLAIM_GROUP_SPLIT_LEAKAGE");
    if (s) groups.set(key, s.name);
  }
}
function scope(v: Record) {
  return v.kind === "policy"
    ? v.source
    : v.kind === "evidence"
      ? { asset: v.asset, source: v.source, claim_group: v.claim_group }
      : v.asset;
}
export function selected(d: Dataset, at: number): Record[] {
  const latest = new Map<string, Record>();
  for (const v of d.records)
    if (
      v.available_at_ms <= at &&
      v.event_at_ms <= at &&
      (!latest.has(v.lineage) ||
        latest.get(v.lineage)!.available_at_ms < v.available_at_ms)
    )
      latest.set(v.lineage, v);
  return [...latest.values()]
    .filter((v) => v.expires_at_ms > at)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export type Rational = { numerator: string; denominator: string };
function gcd(a: bigint, b: bigint): bigint {
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a < 0n ? -a : a;
}
export function rational(n: bigint, d: bigint): Rational {
  if (
    !d ||
    n.toString(2).length > LIMITS.ratioBits ||
    d.toString(2).length > LIMITS.ratioBits
  )
    fail("RATIONAL_LIMIT");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { numerator: (n / g).toString(), denominator: (d / g).toString() };
}
export const mul = (a: Rational, b: Rational) =>
  rational(
    BigInt(a.numerator) * BigInt(b.numerator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
export const div = (a: Rational, b: Rational) =>
  rational(
    BigInt(a.numerator) * BigInt(b.denominator),
    BigInt(a.denominator) * BigInt(b.numerator),
  );
export const add = (a: Rational, b: Rational) =>
  rational(
    BigInt(a.numerator) * BigInt(b.denominator) +
      BigInt(b.numerator) * BigInt(a.denominator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
export function pair(d: Dataset, r: Registration, at: number) {
  const inputs = selected(d, at),
    marks = d.assets.map((a) =>
      inputs.filter((v) => v.kind === "mark" && digest(v.asset) === digest(a)),
    );
  if (marks.some((v) => v.length !== 1)) fail("MARK_UNAVAILABLE_OR_AMBIGUOUS");
  const [b, q] = marks.map((v) => v[0]) as Extract<Record, { kind: "mark" }>[];
  if (
    [b, q].some((v) => at - v.event_at_ms > r.mark_max_age_ms) ||
    Math.abs(b.event_at_ms - q.event_at_ms) > r.max_leg_skew_ms
  )
    fail("MARK_STALE_OR_SKEWED");
  const mappings = inputs.filter((v) => v.kind === "mapping");
  if (
    d.assets.some((a) => {
      const assertions = mappings.filter((v) => digest(v.asset) === digest(a));
      return assertions.length !== 1 || !assertions[0].confirmed;
    })
  )
    fail("SAMPLE_IDENTITY_UNAVAILABLE_OR_AMBIGUOUS");
  return {
    ratio: div(mul(b.price, b.multiplier), mul(q.price, q.multiplier)),
    marks: [b, q],
    inputs: [b, q, ...mappings],
  };
}
export function derive(d: Dataset, r: Registration, at: number) {
  const current = pair(d, r, at),
    past = r.trailing_offsets_ms.map((offset) => pair(d, r, at - offset));
  let mean: Rational = { numerator: "0", denominator: "1" };
  for (const sample of past) mean = add(mean, sample.ratio);
  mean = div(mean, { numerator: String(past.length), denominator: "1" });
  const relative = div(current.ratio, mean);
  const residual = mul(add(relative, { numerator: "-1", denominator: "1" }), {
    numerator: "10000",
    denominator: "1",
  });
  const inputs = selected(d, at),
    base = digest(d.assets[0]);
  const flow = inputs.filter(
    (v) => v.kind === "flow" && digest(v.asset) === base,
  );
  let refusal: string | null = null;
  if (flow.length !== 1) refusal = "FLOW_UNAVAILABLE_OR_AMBIGUOUS";
  const evidence = inputs.filter(
    (v): v is Extract<Record, { kind: "evidence" }> =>
      v.kind === "evidence" && digest(v.asset) === base,
  );
  const permitted = evidence.filter((v) => {
    const policies = inputs.filter(
      (p) => p.kind === "policy" && p.source === v.source,
    );
    if (policies.length !== 1) {
      refusal = "SOURCE_POLICY_UNAVAILABLE_OR_AMBIGUOUS";
      return false;
    }
    return policies[0].kind === "policy" && policies[0].permitted;
  });
  const partition = r.splits.find((s) => at >= s.start_ms && at < s.end_ms);
  if (
    permitted.some(
      (v) =>
        !partition ||
        v.event_at_ms < partition.start_ms ||
        v.event_at_ms >= partition.end_ms,
    )
  )
    refusal = "CLAIM_GROUP_OUTSIDE_PARTITION";
  const claims = new Set(permitted.map((v) => v.claim_group));
  if (claims.size !== 1)
    refusal = claims.size ? "CLAIM_GROUP_AMBIGUOUS" : "EVIDENCE_UNAVAILABLE";
  const parent = new Map<string, string>();
  const find = (s: string): string => {
    let x = s;
    while (parent.has(x)) x = parent.get(x)!;
    return x;
  };
  for (const v of permitted)
    if (v.origin && v.independence_group) {
      const a = find(`o:${v.origin}`),
        b = find(`g:${v.independence_group}`);
      if (a !== b) parent.set(a, b);
    }
  const components = new Map<string, Set<number>>(),
    directions = new Set<number>();
  for (const v of permitted) {
    if (v.direction === null) {
      refusal = "ANNOTATION_UNAVAILABLE";
      continue;
    }
    directions.add(v.direction);
    if (v.origin && v.independence_group) {
      const key = find(`o:${v.origin}`),
        values = components.get(key) ?? new Set<number>();
      values.add(v.direction);
      components.set(key, values);
    }
  }
  const conflict =
    (directions.has(-1) && directions.has(1)) ||
    [...components.values()].some((values) => values.size !== 1);
  if (conflict) refusal = "CONTRADICTORY_CLAIMS";
  const componentDirections = [...components.values()].flatMap((values) =>
    values.size === 1 ? [...values] : [],
  );
  const support = new Set(
    [...components]
      .filter(([, values]) => values.size === 1 && values.has(1))
      .map(([key]) => key),
  );
  const sentiment =
    !conflict && componentDirections.length
      ? Math.trunc(
          (componentDirections.reduce((a, b) => a + b, 0) * 10000) /
            componentDirections.length,
        )
      : 0;
  const f = flow[0] as Extract<Record, { kind: "flow" }> | undefined;
  const causal = [
    ...new Map(
      [...inputs, ...past.flatMap((p) => p.inputs)].map((v) => [v.id, v]),
    ).values(),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const projected = BigInt(residual.numerator) / BigInt(residual.denominator);
  if (projected < -10000n || projected > 10000n)
    refusal = "RESIDUAL_PROJECTION_UNAVAILABLE";
  if (support.size > 100) refusal = "SUPPORT_PROJECTION_UNAVAILABLE";
  const features = {
    sentiment_bps: sentiment,
    independent_sources: support.size,
    flow_bps: f?.flow_bps ?? null,
    liquidity_bps: f?.liquidity_bps ?? null,
    residual_exact_bps: residual,
    residual_bps:
      projected >= -10000n && projected <= 10000n ? Number(projected) : null,
    trailing_mean_ratio: mean,
    pair_ratio: current.ratio,
    refusal,
  };
  return {
    at_ms: at,
    feature_hash: digest({
      version: VERSION,
      at,
      assets: d.assets,
      parameters: {
        estimator: r.estimator,
        offsets: r.trailing_offsets_ms,
        age: r.mark_max_age_ms,
        skew: r.max_leg_skew_ms,
        partition: partition
          ? {
              name: partition.name,
              start_ms: partition.start_ms,
              end_ms: partition.end_ms,
            }
          : null,
      },
      inputs: causal,
      features,
    }),
    features,
    input_ids: causal.map((v) => v.id),
    marks: current.marks,
    data_cost_usdc_micros: f?.data_cost_usdc_micros ?? "0",
  };
}
