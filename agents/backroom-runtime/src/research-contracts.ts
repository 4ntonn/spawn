import * as v from 'valibot';
import {
  NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL, NATIVE_RESEARCH_NORMALIZATION,
  nativeResearchConversation, type NativeResearchBinding,
} from './native-research-contract.ts';
import { canonicalJson, isReadableTimestamp, requireCondition, sha256 } from './contracts.ts';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const LEGACY_DATE_LABEL_PATTERN = /^[A-Z][a-z]{2}, [A-Z][a-z]{2} [0-9]{1,2}, [0-9]{4}$/;
const DATE_LABEL_PATTERN = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9][0-9]?), ([0-9]{4})$/;

function utcDateFor(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  return date;
}

function isValidCalendarDateLabel(value: string): boolean {
  const match = DATE_LABEL_PATTERN.exec(value);
  if (!match) return false;
  const [, weekday, month, dayText, yearText] = match;
  const monthIndex = MONTHS.indexOf(month as typeof MONTHS[number]);
  const day = Number(dayText);
  const year = Number(yearText);
  const date = utcDateFor(year, monthIndex, day);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === monthIndex &&
    date.getUTCDate() === day &&
    WEEKDAYS[date.getUTCDay()] === weekday;
}

function isValidIsoCalendarDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = utcDateFor(year, month - 1, day);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const nonNegativeSafeInteger = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER));
export const researchSelectorSchema = v.strictObject({ owner_id: identifier, project_id: identifier, run_id: identifier });
export const researchBindingSchema = v.strictObject({
  version: v.literal('spawn.native-research-binding.v2'), selector: researchSelectorSchema,
  binding_ref: identifier, binding_hash: digest, owner_hash: digest,
  conversation_id: v.pipe(v.string(), v.minLength(1), v.maxLength(650)), delivery_key: identifier,
  protocol: v.literal(NATIVE_RESEARCH_PROTOCOL), runtime_owner: v.literal(NATIVE_RESEARCH_OWNER),
  normalization_version: v.literal(NATIVE_RESEARCH_NORMALIZATION), transport: v.literal('synthetic_native'),
  // The instructions and message are the exact funded call: for new
  // dispatch each must render as text and have a UTF-8 encoding.
  // Blank-rendering means nothing remains once default-ignorable code
  // points, white space, C0/C1 controls, U+2800, and the invisible format
  // controls outside Default_Ignorable (interlinear annotation anchors
  // U+FFF9-U+FFFB, Egyptian format controls U+13430-U+1343F) are removed;
  // a lone surrogate is not the hashed text once encoded.
  system_instructions: v.pipe(v.string(), v.minLength(1), v.maxLength(32768),
    v.check(value => value.isWellFormed() &&
      value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, '').length > 0)),
  message: v.pipe(v.string(), v.minLength(1), v.maxLength(131072),
    v.check(value => value.isWellFormed() &&
      value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, '').length > 0)),
  date_label: v.pipe(v.string(), v.check(isValidCalendarDateLabel)),
  wire_sha256: digest, max_output_tokens: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2048)),
  deadline_ms: nonNegativeSafeInteger,
});
// Retained (already-admitted) bindings were accepted under the previous
// length-only text rule and legacy date label. Read/abort must keep
// working for them after upgrade -- selector, receipt and binding-hash
// checks intact, original bytes unchanged -- so the retained schema
// restores that rule for the text fields. New dispatch and the model
// provider always use researchBindingSchema above.
export const retainedResearchBindingSchema = v.strictObject({
  ...researchBindingSchema.entries,
  system_instructions: v.pipe(v.string(), v.minLength(1), v.maxLength(32768)),
  message: v.pipe(v.string(), v.minLength(1), v.maxLength(131072)),
  date_label: v.pipe(v.string(), v.regex(LEGACY_DATE_LABEL_PATTERN)),
});
export const researchAdmissionSchema = v.strictObject({
  submissionId: identifier, acceptedAt: v.pipe(v.string(), v.isoTimestamp(), v.check(isValidIsoCalendarDate), v.check(isReadableTimestamp)), uid: identifier,
  deduplicated: v.optional(v.boolean()),
});
export const researchReplySchema = v.pipe(
  v.strictObject({
    version: v.literal('spawn.native-research-model-result.v2'), binding_hash: digest,
    wire_sha256: digest, operation_id: identifier, provenance: v.literal('synthetic_native'),
    output: v.pipe(v.string(), v.minLength(1), v.maxLength(65536),
      v.check(value => value.isWellFormed() &&
        value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu, '').length > 0)), output_hash: digest, capture_hash: digest,
    input_tokens: nonNegativeSafeInteger,
    output_tokens: nonNegativeSafeInteger,
    accounting: v.picklist(['settled', 'held']),
  }),
  v.check(reply => Number.isSafeInteger(reply.input_tokens + reply.output_tokens)),
  v.check(reply => reply.accounting !== 'settled' || reply.output_tokens > 0, 'NATIVE_RESEARCH_ORIGINAL_CHANGED'),
);
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function snapshotOwnDataObject(value: unknown): Record<string, unknown> {
  // A revoked Proxy or a throwing trap must fail closed with the typed code,
  // as parseBinding does in contracts.ts, not leak a raw TypeError or an
  // arbitrary trap error to bridge and provider callers.
  let ownKeys: Array<string | symbol>;
  try {
    requireCondition(isPlainObject(value), 'NATIVE_RESEARCH_BINDING_CHANGED');
    ownKeys = Reflect.ownKeys(value);
  } catch {
    // Normalize unconditionally, as the descriptor catch below does: the
    // caught value comes from the failing code, so inspecting it
    // (instanceof, .message) can itself throw and escape untyped. Every
    // failure in this try is a binding-changed condition, including
    // requireCondition's own.
    throw new Error('NATIVE_RESEARCH_BINDING_CHANGED');
  }
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of ownKeys) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new Error('NATIVE_RESEARCH_BINDING_CHANGED');
    }
    // Workers RPC adds a non-enumerable disposer to every object it returns.
    if (key === Symbol.dispose && desc?.enumerable === false) continue;
    requireCondition(typeof key === 'string', 'NATIVE_RESEARCH_BINDING_CHANGED');
    requireCondition(desc !== undefined && desc.enumerable && 'value' in desc, 'NATIVE_RESEARCH_BINDING_CHANGED');
    copy[key] = desc.value;
  }
  return copy;
}

export async function parseResearchBinding(
  value: unknown,
  options?: { allowLegacyDateLabel?: boolean },
): Promise<NativeResearchBinding> {
  let allowLegacyDateLabel = false;
  if (options !== undefined) {
    const ownOptions = snapshotOwnDataObject(options);
    const optionKeys = Object.keys(ownOptions);
    requireCondition(optionKeys.every(key => key === 'allowLegacyDateLabel'), 'NATIVE_RESEARCH_BINDING_CHANGED');
    if (Object.prototype.hasOwnProperty.call(ownOptions, 'allowLegacyDateLabel')) {
      requireCondition(typeof ownOptions.allowLegacyDateLabel === 'boolean', 'NATIVE_RESEARCH_BINDING_CHANGED');
      allowLegacyDateLabel = ownOptions.allowLegacyDateLabel;
    }
  }
  const ownBinding = snapshotOwnDataObject(value);
  requireCondition(Object.prototype.hasOwnProperty.call(ownBinding, 'selector'), 'NATIVE_RESEARCH_BINDING_CHANGED');
  ownBinding.selector = snapshotOwnDataObject(ownBinding.selector);
  const schema = allowLegacyDateLabel ? retainedResearchBindingSchema : researchBindingSchema;
  const binding = v.parse(schema, ownBinding);
  const { binding_hash, wire_sha256: _wire, ...basis } = binding;
  requireCondition(binding_hash === await sha256(canonicalJson(basis)) &&
    binding.conversation_id === nativeResearchConversation(binding.selector), 'NATIVE_RESEARCH_BINDING_CHANGED');
  return binding;
}
