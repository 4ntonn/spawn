import * as v from 'valibot';
import {
  backroomManifestSchema,
  DUTY_RECEIPT_VERSION,
  dutyHumanSubmissionSchema,
  DutyRuntimeError,
  type BackroomArchetype,
  type BackroomDutyReceipt,
  type BackroomManifest,
  type DutyArchetypeProvider,
  type DutyEvidenceKind,
  type DutyExecutionRequest,
  type DutyLifecycleFence,
  type DutyHumanSubmission,
  type DutyStageAttempt,
  type DutyStageExecutionInput,
  type DutyStageExecutionResult,
  type DutyStage,
  type DutyStageReceipt,
  type PendingHumanStage,
} from './duty-contracts.ts';

function isWellFormedUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 32) {
    throw new DutyRuntimeError('DUTY_JSON_DEPTH_EXCEEDED', 422);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new DutyRuntimeError('DUTY_JSON_NUMBER_INVALID', 422);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item, depth + 1)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue, depth + 1)}`)
      .join(',')}}`;
  }
  throw new DutyRuntimeError('DUTY_JSON_TYPE_INVALID', 422);
}

function defaultEvidenceForArchetype(archetype: BackroomArchetype): DutyEvidenceKind {
  switch (archetype) {
    case 'art':
      return 'image';
    case 'video':
      return 'video';
    case 'coding':
      return 'record';
    case 'research':
    case 'live_avatar':
      return 'text';
  }
}

async function sha256Hex(value: unknown): Promise<string> {
  const encoded = canonicalJson(value);
  if (!isWellFormedUtf16(encoded)) {
    throw new DutyRuntimeError('DUTY_HASH_TEXT_INVALID', 422);
  }
  const bytes = new TextEncoder().encode(encoded);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifyManifestDigest(manifest: BackroomManifest): Promise<string> {
  const { manifest_sha256, ...unsigned } = manifest;
  const computed = await sha256Hex(unsigned);
  if (computed !== manifest_sha256) {
    throw new DutyRuntimeError('MANIFEST_DIGEST_MISMATCH', 422);
  }
  return computed;
}

export function resolveEffectiveStages(manifest: BackroomManifest): DutyStage[] {
  if (manifest.native_stages.length > 0) {
    // A copy, not the manifest's own list: mutating the resolved stages
    // must not rewrite the digest-checked manifest they came from.
    return structuredClone(manifest.native_stages);
  }
  return [
    {
      id: 'custodian-duty',
      contributor: 'agent',
      evidence: defaultEvidenceForArchetype(manifest.archetype),
      roleId: 'custodian',
      roleName: manifest.custodian.name,
      action: manifest.custodian.duties.join(' '),
    },
  ];
}

function selectVisiblePriorReceipts(
  stage: DutyStage,
  completed: readonly DutyStageReceipt[],
): DutyStageReceipt[] {
  if (stage.inputStepIds === undefined) {
    return completed.length > 0 ? [completed[completed.length - 1]] : [];
  }
  if (stage.inputStepIds.length === 0) {
    return [];
  }
  const allowed = new Set(stage.inputStepIds);
  return completed.filter((receipt) => allowed.has(receipt.stage_id));
}

// selectVisiblePriorReceipts only filters the receipts that already exist,
// so a stage whose declared inputStepIds name a missing, later, or repeated
// stage (or itself) would silently run without that input and could still
// complete and verify. A duplicated stage id is the same defect from the
// other side: receipts and journal entries are keyed by stage id, so the
// second stage would be indistinguishable from the first. Refuse a stage
// graph that is not a sequence of distinct stages each naming only distinct
// earlier stages, before the lifecycle fence or any provider effect.
function validateStageGraph(stages: readonly DutyStage[]): void {
  const earlier = new Set<string>();
  for (const stage of stages) {
    if (earlier.has(stage.id)) {
      throw new DutyRuntimeError('DUTY_STAGE_GRAPH_INVALID', 422);
    }
    const inputs = stage.inputStepIds ?? [];
    if (
      new Set(inputs).size !== inputs.length ||
      inputs.some((inputId) => !earlier.has(inputId))
    ) {
      throw new DutyRuntimeError('DUTY_STAGE_GRAPH_INVALID', 422);
    }
    earlier.add(stage.id);
  }
}

function validateNonEmptyInput(value: string): string {
  // \S alone admits a brief, materials note or request id made only of
  // blank-rendering characters (zero-width/format controls, the braille
  // blank, lone combining marks): trim() keeps them, so the provider would
  // execute a duty whose brief displays as nothing. Require visible text,
  // the same blank-rendering set work-preference.ts applies; visible text
  // containing such characters (ZWJ emoji, marks on a base) still passes.
  if (
    typeof value !== 'string' ||
    value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu, '').length === 0
  ) {
    throw new DutyRuntimeError('DUTY_INPUT_INVALID', 422);
  }
  return value.trim();
}

type DutyStageWork =
  | { kind: 'submit'; submission: DutyHumanSubmission }
  | { kind: 'issue' | 'reconcile'; attempt: DutyStageAttempt };

export interface DutyStageJournal {
  acquire(
    stage: DutyStage,
  ): { kind: 'completed'; receipt: DutyStageReceipt } | { kind: 'wait' } | DutyStageWork;
  commit(stage: DutyStage, work: DutyStageWork, receipt: DutyStageReceipt): void;
}

export interface ExecuteBackroomDutyOptions {
  lifecycleFence: DutyLifecycleFence;
  provider?: DutyArchetypeProvider;
  journal?: DutyStageJournal;
}

export function requiresHumanEvidence(stage: DutyStage): boolean {
  return stage.contributor === 'human' || stage.manualEvidence !== undefined;
}

function invalidSubmission(): never {
  throw new DutyRuntimeError('HUMAN_SUBMISSION_INVALID', 422);
}

async function manualReceipt(
  stage: DutyStage,
  roomId: string,
  inputStageIds: string[],
  raw: DutyHumanSubmission,
): Promise<DutyStageReceipt> {
  const parsed = v.safeParse(dutyHumanSubmissionSchema, raw);
  if (!parsed.success) invalidSubmission();
  const submission = parsed.output;
  if (
    submission.stage_id !== stage.id ||
    submission.evidence_kind !== (stage.manualEvidence ?? stage.evidence) ||
    !submission.artifact_ref ||
    !Number.isFinite(Date.parse(submission.submitted_at))
  )
    invalidSubmission();

  const output = {
    content: submission.content,
    submitted_at: submission.submitted_at,
    artifact_ref: submission.artifact_ref,
    input_stage_ids: inputStageIds,
  };
  const evidence = {
    stage_id: stage.id,
    contributor: 'human' as const,
    role_id: stage.roleId,
    evidence_kind: submission.evidence_kind,
    submitted_by: submission.submitted_by,
    output,
  };
  return {
    ...evidence,
    role_name: stage.roleName,
    input_stage_ids: inputStageIds,
    summary: humanSummary(roomId, stage.id, submission.content),
    artifact_sha256: await sha256Hex(evidence),
    checks_passed: true,
  };
}

async function agentReceipt(
  stage: DutyStage,
  inputStageIds: string[],
  result: DutyStageExecutionResult,
): Promise<DutyStageReceipt> {
  if (
    !result ||
    typeof result.checks_passed !== 'boolean' ||
    result.evidence_kind !== stage.evidence ||
    typeof result.summary !== 'string' ||
    !result.summary.trim() ||
    !result.output ||
    typeof result.output !== 'object' ||
    Array.isArray(result.output)
  )
    throw new DutyRuntimeError('DUTY_STAGE_RESULT_INVALID', 422);
  const output: Record<string, unknown> = JSON.parse(canonicalJson(result.output));
  if (result.checks_passed && Object.keys(output).length === 0) {
    throw new DutyRuntimeError('DUTY_STAGE_RESULT_INVALID', 422);
  }
  const evidence = {
    stage_id: stage.id,
    contributor: 'agent' as const,
    role_id: stage.roleId,
    evidence_kind: result.evidence_kind,
    summary: result.summary,
    output,
  };
  const checksPassed = result.checks_passed;
  return {
    ...evidence,
    role_name: stage.roleName,
    input_stage_ids: inputStageIds,
    artifact_sha256: await sha256Hex(evidence),
    checks_passed: checksPassed,
  };
}

function humanSummary(roomId: string, stageId: string, content: string): string {
  // slice() counts UTF-16 code units, so an astral character straddling
  // the 120-unit summary cap would leave a lone high surrogate in the
  // receipt summary: not well-formed UTF-16, and a UTF-8 round trip
  // rewrites it to U+FFFD. Drop the split character whole; the full
  // content stays in the evidence output and its digest stays unchanged.
  const truncated = content.slice(0, 120);
  const summaryText = /[\uD800-\uDBFF]$/.test(truncated)
    ? truncated.slice(0, -1)
    : truncated;
  return `[human] ${roomId}/${stageId}: ${summaryText}`;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length &&
    actual.every((key, index) => key === [...keys].sort()[index]);
}

/**
 * A retained journal receipt is recovered work, not new authority: it must
 * still be the receipt manualReceipt/agentReceipt would have minted for this
 * stage. Binding fields alone let a corrupt row keep checks_passed while
 * replacing the output, summary or artifact digest, and verification then
 * completes on evidence that was never produced. Recompute the evidence
 * digest from the receipt's own fields and refuse any mismatch.
 */
async function retainedReceiptValid(
  stage: DutyStage,
  roomId: string,
  inputStageIds: string[],
  manual: boolean,
  receipt: DutyStageReceipt,
): Promise<boolean> {
  try {
    if (!plainRecord(receipt) || !plainRecord(receipt.output)) return false;
    const baseKeys = [
      'stage_id', 'contributor', 'role_id', 'role_name', 'evidence_kind',
      'input_stage_ids', 'summary', 'output', 'artifact_sha256', 'checks_passed',
    ];
    if (!exactKeys(receipt, manual ? [...baseKeys, 'submitted_by'] : baseKeys)) return false;
    if (
      receipt.stage_id !== stage.id ||
      receipt.role_id !== stage.roleId ||
      receipt.role_name !== stage.roleName ||
      receipt.contributor !== (manual ? 'human' : 'agent') ||
      receipt.evidence_kind !== (stage.manualEvidence ?? stage.evidence) ||
      canonicalJson(receipt.input_stage_ids) !== canonicalJson(inputStageIds) ||
      typeof receipt.summary !== 'string' || !receipt.summary.trim() ||
      typeof receipt.checks_passed !== 'boolean' ||
      typeof receipt.artifact_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(receipt.artifact_sha256)
    ) return false;
    let evidence: Record<string, unknown>;
    if (manual) {
      const output = receipt.output;
      if (
        receipt.checks_passed !== true ||
        typeof receipt.submitted_by !== 'string' || !/\S/.test(receipt.submitted_by) ||
        !exactKeys(output, ['content', 'submitted_at', 'artifact_ref', 'input_stage_ids']) ||
        typeof output.content !== 'string' || !/\S/.test(output.content) ||
        typeof output.artifact_ref !== 'string' || !/\S/.test(output.artifact_ref) ||
        typeof output.submitted_at !== 'string' ||
        !Number.isFinite(Date.parse(output.submitted_at)) ||
        canonicalJson(output.input_stage_ids) !== canonicalJson(inputStageIds) ||
        receipt.summary !== humanSummary(roomId, stage.id, output.content)
      ) return false;
      evidence = {
        stage_id: receipt.stage_id,
        contributor: 'human',
        role_id: receipt.role_id,
        evidence_kind: receipt.evidence_kind,
        submitted_by: receipt.submitted_by,
        output,
      };
    } else {
      if (receipt.checks_passed && Object.keys(receipt.output).length === 0) return false;
      evidence = {
        stage_id: receipt.stage_id,
        contributor: 'agent',
        role_id: receipt.role_id,
        evidence_kind: receipt.evidence_kind,
        summary: receipt.summary,
        output: receipt.output,
      };
    }
    return receipt.artifact_sha256 === await sha256Hex(evidence);
  } catch {
    return false;
  }
}

export async function executeBackroomDuty(
  rawManifest: BackroomManifest,
  request: DutyExecutionRequest,
  options: ExecuteBackroomDutyOptions,
): Promise<BackroomDutyReceipt> {
  const manifest = v.parse(backroomManifestSchema, rawManifest);
  if (request.room_id !== manifest.room_id) {
    throw new DutyRuntimeError('DUTY_ROOM_MISMATCH', 409);
  }
  if (request.trigger === 'owner_resume' || Object.keys(request.human_submissions ?? {}).length) {
    throw new DutyRuntimeError('DUTY_RESUME_REQUIRED', 409);
  }

  if (!['authorized_request', 'commission'].includes(request.trigger) || manifest.automatic_runs !== false) {
    throw new DutyRuntimeError('AUTOMATIC_RUNS_DISABLED', 409);
  }

  const requestId = validateNonEmptyInput(request.request_id);
  const brief = validateNonEmptyInput(request.brief);
  const materials = validateNonEmptyInput(request.materials_and_permissions);

  const service =
    request.service_id === undefined
      ? manifest.services[0]
      : manifest.services.find((candidate) => candidate.service_id === request.service_id);
  if (!service) {
    throw new DutyRuntimeError('DUTY_SERVICE_NOT_FOUND', 404);
  }

  const runtimeRoomId = request.runtime_room_id ?? manifest.native_target_room_id ?? manifest.room_id;
  const provider = options.provider;
  const expectedLease = request.expected_lease_generation;
  await verifyManifestDigest(manifest);
  const stages = resolveEffectiveStages(manifest);
  validateStageGraph(stages);
  const initialLease = await options.lifecycleFence.assertRunning(runtimeRoomId, expectedLease);

  const stageReceipts: DutyStageReceipt[] = [];
  let pendingHumanStage: PendingHumanStage | null = null;
  let activeLease = initialLease;

  for (const stage of stages) {
    activeLease = await options.lifecycleFence.assertRunning(runtimeRoomId, activeLease);
    const visiblePrior = selectVisiblePriorReceipts(stage, stageReceipts);
    const inputStageIds = visiblePrior.map((item) => item.stage_id);
    const manual = requiresHumanEvidence(stage);
    const work = options.journal?.acquire(stage);
    let receipt: DutyStageReceipt;

    if (work?.kind === 'completed') {
      receipt = work.receipt;
      if (!await retainedReceiptValid(stage, manifest.room_id, inputStageIds, manual, receipt))
        throw new DutyRuntimeError('DUTY_STAGE_BINDING_CHANGED');
    } else if (manual && (!work || work.kind === 'wait')) {
      pendingHumanStage = {
        stage_id: stage.id,
        role_id: stage.roleId,
        role_name: stage.roleName,
        action: stage.action,
        evidence_kind: stage.manualEvidence ?? stage.evidence,
        input_stage_ids: inputStageIds,
      };
      break;
    } else {
      if (work?.kind === 'wait' || manual !== (work?.kind === 'submit')) {
        throw new DutyRuntimeError('DUTY_STAGE_BINDING_CHANGED');
      }
      if (work?.kind === 'submit') {
        receipt = await manualReceipt(stage, manifest.room_id, inputStageIds, work.submission);
      } else {
        if (!provider) throw new DutyRuntimeError('DUTY_PROVIDER_UNAVAILABLE', 503);
        if (!work) throw new DutyRuntimeError('DUTY_JOURNAL_REQUIRED');
        const input: DutyStageExecutionInput = structuredClone({
          manifest,
          service,
          stage,
          brief,
          materials_and_permissions: materials,
          visible_prior_receipts: visiblePrior,
          declared_capabilities: manifest.declared_capabilities,
          attempt: work.attempt,
        });
        const result =
          work.kind === 'reconcile'
            ? await provider.reconcileStage?.(input)
            : await provider.executeStage(input);
        if (result == null) throw new DutyRuntimeError('DUTY_STAGE_UNRESOLVED');
        receipt = await agentReceipt(stage, inputStageIds, result);
      }
      activeLease = await options.lifecycleFence.assertRunning(runtimeRoomId, activeLease);
      if (work) options.journal?.commit(stage, work, receipt);
    }
    stageReceipts.push(receipt);
    if (!receipt.checks_passed) break;
  }

  const receiptByStage = new Map(stageReceipts.map((r) => [r.stage_id, r]));
  const requiredStages =
    manifest.native_stages.length > 0
      ? service.verification_predicate.required_stage_ids
      : ['custodian-duty'];
  const verificationPassed =
    pendingHumanStage === null &&
    requiredStages.length > 0 &&
    requiredStages.every((id) => receiptByStage.get(id)?.checks_passed === true) &&
    stageReceipts.every((r) => r.checks_passed === true);

  const status: BackroomDutyReceipt['status'] = pendingHumanStage
    ? 'awaiting_human'
    : verificationPassed
      ? 'completed'
      : 'failed';
  const artifact_digest_sha256 = await sha256Hex(
    stageReceipts.map((r) => ({ stage_id: r.stage_id, artifact_sha256: r.artifact_sha256 })),
  );

  const unsignedReceipt = {
    schema_version: DUTY_RECEIPT_VERSION,
    request_id: requestId,
    room_id: manifest.room_id,
    runtime_room_id: runtimeRoomId,
    site: manifest.site,
    campus_id: manifest.campus_id,
    archetype: manifest.archetype,
    service_id: service.service_id,
    manifest_sha256: manifest.manifest_sha256,
    lease_generation: activeLease,
    status,
    custodian_name: manifest.custodian.name,
    stage_receipts: stageReceipts,
    pending_human_stage: pendingHumanStage,
    verification_passed: verificationPassed,
    acceptance: service.verification_predicate.acceptance,
    artifact_digest_sha256,
  };

  const receipt_sha256 = await sha256Hex(unsignedReceipt);
  await options.lifecycleFence.assertRunning(runtimeRoomId, activeLease);
  return { ...unsignedReceipt, receipt_sha256 };
}
