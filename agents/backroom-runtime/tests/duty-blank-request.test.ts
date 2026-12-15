import assert from 'node:assert/strict';
import test from 'node:test';
import { getBackroomManifest } from '../src/duty-catalogue.ts';
import type { DutyExecutionRequest } from '../src/duty-contracts.ts';
import { executeBackroomDuty, type DutyStageJournal } from '../src/duty-runner.ts';

test('a blank-rendering duty brief, materials or request id never reaches the provider', async () => {
  const manifest = getBackroomManifest('AL1C3-00');
  const base: DutyExecutionRequest = {
    trigger: 'authorized_request', room_id: 'AL1C3-00', runtime_room_id: 'room_fixture_duty',
    request_id: 'request_fixture', brief: 'Review the selected synthetic material.',
    materials_and_permissions: 'Synthetic fixture, private review only.', expected_lease_generation: 7,
  };
  for (const patch of [
    { brief: '\u200b\u2060' },
    { materials_and_permissions: '\u2800' },
    { request_id: '\ufeff' },
  ]) {
    let issued = 0;
    const journal: DutyStageJournal = {
      acquire(stage) {
        return {
          kind: 'issue',
          attempt: {
            attempt_id: 'attempt_' + stage.id, request_id: base.request_id,
            idempotency_key: 'original_' + stage.id, runtime_room_id: base.runtime_room_id!,
            lease_generation: 7,
          },
        };
      },
      commit() {},
    };
    await assert.rejects(
      () => executeBackroomDuty(manifest, { ...base, ...patch }, {
        journal,
        lifecycleFence: { assertRunning: () => 7 },
        provider: {
          async executeStage(input) {
            issued++;
            return {
              summary: 'Synthetic original reviewed.', evidence_kind: input.stage.evidence,
              output: { fixture: true }, checks_passed: true,
            };
          },
        },
      }),
      /DUTY_INPUT_INVALID/,
    );
    assert.equal(issued, 0);
  }
});
