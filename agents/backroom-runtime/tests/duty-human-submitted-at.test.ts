import assert from 'node:assert/strict';
import test from 'node:test';
import { getBackroomManifest } from '../src/duty-catalogue.ts';
import type {
  DutyArchetypeProvider,
  DutyExecutionRequest,
} from '../src/duty-contracts.ts';
import {
  executeBackroomDuty,
  requiresHumanEvidence,
  type DutyStageJournal,
} from '../src/duty-runner.ts';

async function runWithSubmittedAt(submittedAt: string) {
  const manifest = getBackroomManifest('SIDECAR-08');
  const request: DutyExecutionRequest = {
    trigger: 'authorized_request', room_id: 'SIDECAR-08',
    runtime_room_id: 'room_fixture_duty', request_id: 'request_fixture',
    brief: 'Review the selected synthetic material.',
    materials_and_permissions: 'Synthetic fixture, private review only.',
    expected_lease_generation: 7,
  };
  const provider: DutyArchetypeProvider = {
    async executeStage(input) {
      return {
        summary: 'Synthetic original reviewed.', evidence_kind: input.stage.evidence,
        output: { fixture: true }, checks_passed: true,
      };
    },
  };
  const journal: DutyStageJournal = {
    acquire(stage) {
      if (requiresHumanEvidence(stage)) {
        return {
          kind: 'submit',
          submission: {
            stage_id: stage.id,
            submitted_by: 'human_fixture',
            evidence_kind: stage.manualEvidence ?? stage.evidence,
            content: 'Synthetic human evidence.',
            artifact_ref: 'artifact_fixture',
            submitted_at: submittedAt,
          },
        };
      }
      return {
        kind: 'issue',
        attempt: {
          attempt_id: 'attempt_' + stage.id, request_id: request.request_id,
          idempotency_key: 'original_' + stage.id,
          runtime_room_id: request.runtime_room_id!, lease_generation: 7,
        },
      };
    },
    commit() {},
  };
  return executeBackroomDuty(manifest, request, {
    provider, journal, lifecycleFence: { assertRunning: () => 7 },
  });
}

test('human evidence submitted on a date that does not exist is rejected', async () => {
  await assert.rejects(
    runWithSubmittedAt('2026-02-30T00:00:00.000Z'),
    /HUMAN_SUBMISSION_INVALID/,
  );
  await assert.rejects(
    runWithSubmittedAt('2025-02-29T00:00:00.000Z'),
    /HUMAN_SUBMISSION_INVALID/,
  );
  await assert.rejects(
    runWithSubmittedAt('2026-04-31T00:00:00.000Z'),
    /HUMAN_SUBMISSION_INVALID/,
  );
});

test('human evidence submitted on a real leap day is accepted whole', async () => {
  const result = await runWithSubmittedAt('2024-02-29T00:00:00.000Z');
  const receipt = result.stage_receipts[0];
  assert.equal(receipt.contributor, 'human');
  assert.equal(receipt.checks_passed, true);
  assert.equal(
    (receipt.output as { submitted_at: string }).submitted_at,
    '2024-02-29T00:00:00.000Z',
  );
});
