import type {
  BackroomArchetype,
  DutyArchetypeProvider,
  DutyStageExecutionInput,
  DutyStageExecutionResult,
} from './duty-contracts.ts';

type ArchetypeHandler = (input: DutyStageExecutionInput) => DutyStageExecutionResult;

const SPECIAL_SITE_MODES: Readonly<Record<string, string>> = Object.freeze({
  'The Backrooms': 'observatory_index_hub',
  'CHAR-67': 'character_media_stage',
  'AL1C3-00': 'alice_code_auditor',
});

function priorSummaryList(input: DutyStageExecutionInput): Array<{
  stage_id: string;
  role_id: string;
  artifact_sha256: string;
}> {
  return input.visible_prior_receipts.map((receipt) => ({
    stage_id: receipt.stage_id,
    role_id: receipt.role_id,
    artifact_sha256: receipt.artifact_sha256,
  }));
}

function baseStageMetadata(input: DutyStageExecutionInput): Record<string, unknown> {
  const specialMode = SPECIAL_SITE_MODES[input.manifest.room_id];
  return {
    room_id: input.manifest.room_id,
    site: input.manifest.site,
    campus_id: input.manifest.campus_id,
    archetype: input.manifest.archetype,
    ...(specialMode ? { special_mode: specialMode } : {}),
    preview_only: true,
    stage_id: input.stage.id,
    role_id: input.stage.roleId,
    declared_capabilities: [...input.declared_capabilities],
    cited_prior_artifacts: priorSummaryList(input),
    acceptance_target: input.service.verification_predicate.acceptance,
  };
}

function runResearchStage(input: DutyStageExecutionInput): DutyStageExecutionResult {
  const findings = [
    `Grounded synthesis for ${input.manifest.room_id} (${input.stage.roleName})`,
    `Scope: ${input.brief}`,
    `Cleared permissions: ${input.materials_and_permissions}`,
  ];
  return {
    summary: `[research] ${input.manifest.room_id}/${input.stage.id}: ${input.stage.action}`,
    evidence_kind: input.stage.evidence,
    checks_passed: false,
    output: {
      ...baseStageMetadata(input),
      runner: 'research.v1',
      findings,
      contradiction_check: 'not_run',
      prior_receipt_count: input.visible_prior_receipts.length,
    },
  };
}

function runArtStage(input: DutyStageExecutionInput): DutyStageExecutionResult {
  return {
    summary: `[art] ${input.manifest.room_id}/${input.stage.id}: ${input.stage.action}`,
    evidence_kind: input.stage.evidence,
    checks_passed: false,
    output: {
      ...baseStageMetadata(input),
      runner: 'art.v1',
      visual_specification: {
        directive: input.stage.action,
        brief: input.brief,
        rights_clearance: input.materials_and_permissions,
      },
      render_target_kind: input.stage.evidence === 'image' ? 'storyboard_panel_plate' : 'art_specification',
      prior_receipt_count: input.visible_prior_receipts.length,
    },
  };
}

function runCodingStage(input: DutyStageExecutionInput): DutyStageExecutionResult {
  return {
    summary: `[coding] ${input.manifest.room_id}/${input.stage.id}: ${input.stage.action}`,
    evidence_kind: input.stage.evidence,
    checks_passed: false,
    output: {
      ...baseStageMetadata(input),
      runner: 'coding.v1',
      patch_plan: {
        action: input.stage.action,
        brief: input.brief,
        permissions: input.materials_and_permissions,
      },
      verification_predicate: {
        predicate_id: 'V(y, x)',
        status: 'not_run',
        acceptance: input.service.verification_predicate.acceptance,
      },
      prior_receipt_count: input.visible_prior_receipts.length,
    },
  };
}

function runVideoStage(input: DutyStageExecutionInput): DutyStageExecutionResult {
  const videoTool = input.manifest.video_tool ?? 'sequence';
  const clipperModalHook =
    videoTool === 'clips'
      ? 'spawn_clipper.process_clip_plan'
      : videoTool === 'memes'
        ? 'spawn_clipper.caption_rights_review'
        : 'spawn_clipper.sequence_storyboard';
  return {
    summary: `[video:${videoTool}] ${input.manifest.room_id}/${input.stage.id}: ${input.stage.action}`,
    evidence_kind: input.stage.evidence,
    checks_passed: false,
    output: {
      ...baseStageMetadata(input),
      runner: 'video.v1',
      video_tool: videoTool,
      clipper_modal_hook: clipperModalHook,
      shot_manifest: {
        action: input.stage.action,
        brief: input.brief,
        cleared_sources: input.materials_and_permissions,
      },
      prior_receipt_count: input.visible_prior_receipts.length,
    },
  };
}

function runLiveAvatarStage(input: DutyStageExecutionInput): DutyStageExecutionResult {
  return {
    summary: `[live_avatar] ${input.manifest.room_id}/${input.stage.id}: ${input.stage.action}`,
    evidence_kind: input.stage.evidence,
    checks_passed: false,
    output: {
      ...baseStageMetadata(input),
      runner: 'live_avatar.v1',
      session_directive: {
        persona: input.manifest.custodian.persona,
        action: input.stage.action,
        brief: input.brief,
        permissions: input.materials_and_permissions,
      },
      prior_receipt_count: input.visible_prior_receipts.length,
    },
  };
}

export const ARCHETYPE_RUNNERS: Readonly<Record<BackroomArchetype, ArchetypeHandler>> = Object.freeze({
  research: runResearchStage,
  art: runArtStage,
  coding: runCodingStage,
  video: runVideoStage,
  live_avatar: runLiveAvatarStage,
});

export function createDefaultArchetypeProvider(): DutyArchetypeProvider {
  return {
    async executeStage(input: DutyStageExecutionInput): Promise<DutyStageExecutionResult> {
      const handler = ARCHETYPE_RUNNERS[input.manifest.archetype];
      if (!handler) {
        throw new Error(`UNSUPPORTED_BACKROOM_ARCHETYPE:${input.manifest.archetype}`);
      }
      return handler(input);
    },
  };
}
