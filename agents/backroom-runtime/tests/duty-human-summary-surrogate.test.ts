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

// SIDECAR-08 opens with a human stage (see duty-catalogue.test.ts), so a
// journal can submit human evidence for it without a provider execution.
async function runWithHumanContent(content: string) {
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
            content,
            artifact_ref: 'artifact_fixture',
            submitted_at: '2026-12-14T00:00:00.000Z',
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
  const lifecycleFence = { assertRunning: () => 7 };
  const result = await executeBackroomDuty(manifest, request, {
    provider, journal, lifecycleFence,
  });
  return { manifest, result };
}

test('a human summary never splits an astral character at the 120-unit cap', async () => {
  // 119 BMP units + one astral character (2 UTF-16 units) straddles the
  // cap: slice(0, 120) alone would keep only the high surrogate.
  const content = 'a'.repeat(119) + '\u{1F600}' + 'tail';
  const { manifest, result } = await runWithHumanContent(content);
  const receipt = result.stage_receipts[0];
  assert.equal(receipt.contributor, 'human');
  assert.equal(receipt.summary.isWellFormed(), true);
  assert.equal(
    receipt.summary,
    `[human] SIDECAR-08/${manifest.native_stages[0].id}: ${'a'.repeat(119)}`,
  );
  // The evidence output keeps the submitted content whole.
  assert.equal((receipt.output as { content: string }).content, content);
});

test('an astral character fully inside the cap stays in the human summary', async () => {
  const content = 'a'.repeat(118) + '\u{1F600}' + 'tail';
  const { manifest, result } = await runWithHumanContent(content);
  const receipt = result.stage_receipts[0];
  assert.equal(receipt.summary.isWellFormed(), true);
  assert.equal(
    receipt.summary,
    `[human] SIDECAR-08/${manifest.native_stages[0].id}: ${'a'.repeat(118)}\u{1F600}`,
  );
});
