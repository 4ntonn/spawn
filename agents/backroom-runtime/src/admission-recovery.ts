import * as v from 'valibot';
import { receiptSchema, requireCondition, sha256, type NativeDispatchReceipt } from './contracts.ts';

/** Lookup only: this port must never prepare or enqueue a new delivery. */
export interface NativeAdmissionLookup {
  binding_ref: string;
  binding_hash: string;
  conversation_id: string;
  delivery_key: string;
}
export type NativeAdmissionRecovery = (intent: NativeAdmissionLookup) => Promise<NativeDispatchReceipt | null>;
export interface NativeAdmissionNamespace {
  getByName(name: string): { recoverNativeAdmission(intent: NativeAdmissionLookup): Promise<NativeDispatchReceipt | null> };
}

/** Native authorities historically use either null or a typed missing-admission error. */
export async function existingAdmission(read: () => Promise<unknown>, missingCode: string): Promise<NativeDispatchReceipt | null> {
  let value: unknown;
  try { value = await read(); }
  catch (error) {
    if (error instanceof Error && error.message === missingCode) return null;
    throw error;
  }
  return value === null || value === undefined ? null : v.parse(receiptSchema, value);
}

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const lookupSchema = v.strictObject({
  binding_ref: identifier,
  binding_hash: v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/)),
  conversation_id: identifier,
  delivery_key: identifier,
});

/** Frozen Flue 2.3.0 keyed-delivery format. Keep this covered by the workerd gate. */
export async function keyedSubmissionId(agent: string, intent: NativeAdmissionLookup): Promise<string> {
  const digest = await sha256(`flue-submission-key\n${agent}\n${intent.conversation_id}\n${intent.delivery_key}`);
  return `sub_ik_${digest.slice(7, 39)}`;
}

/** Read the original durable payload; a missing or incomplete admission never becomes a new one. */
export async function recoverFlueAdmission(
  agent: string,
  sql: Pick<SqlStorage, 'exec'>,
  raw: NativeAdmissionLookup,
  instanceInfo: () => Promise<{ exists?: boolean; uid?: string }>,
): Promise<NativeDispatchReceipt | null> {
  const intent = v.parse(lookupSchema, raw);
  const submissionId = await keyedSubmissionId(agent, intent);
  const rows = Array.from(sql.exec<{ kind: string; payload: string; accepted_at: number; canonical_ready_at: number | null }>(
    'SELECT kind, payload, accepted_at, canonical_ready_at FROM flue_agent_submissions WHERE submission_id = ?', submissionId,
  ));
  if (rows.length === 0) return null;
  requireCondition(rows.length === 1, 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  const row = rows[0];
  requireCondition(row.kind === 'dispatch', 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  // Flue has not issued a receipt before the original conversation is materialized.
  if (row.canonical_ready_at === null) return null;
  requireCondition(Number.isSafeInteger(row.accepted_at) && row.accepted_at >= 0 &&
    Number.isSafeInteger(row.canonical_ready_at) && row.canonical_ready_at >= row.accepted_at,
    'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  const input = JSON.parse(row.payload);
  requireCondition(input?.kind === 'dispatch' && input.submissionId === submissionId &&
    input.agent === agent && input.id === intent.conversation_id &&
    input.initialData?.binding_ref === intent.binding_ref &&
    input.initialData?.binding_hash === intent.binding_hash &&
    Date.parse(input.acceptedAt) === row.accepted_at, 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  const instance = await instanceInfo();
  requireCondition(instance.exists === true, 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  return v.parse(receiptSchema, { submissionId, acceptedAt: input.acceptedAt, uid: instance.uid, deduplicated: true });
}
