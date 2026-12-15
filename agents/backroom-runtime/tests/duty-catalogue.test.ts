import assert from 'node:assert/strict';
import test from 'node:test';
import { getBackroomManifest, loadBackroomCatalogue } from '../src/duty-catalogue.ts';
import { createDefaultArchetypeProvider } from '../src/duty-archetypes.ts';
import {
  DutyRuntimeError,
  type BackroomManifest,
  type DutyArchetypeProvider,
  type DutyExecutionRequest,
  type DutyStageReceipt,
} from '../src/duty-contracts.ts';
import {
  executeBackroomDuty,
  requiresHumanEvidence,
  resolveEffectiveStages,
  verifyManifestDigest,
  type DutyStageJournal,
} from '../src/duty-runner.ts';

function fixture(room = 'AL1C3-00') {
  const manifest = getBackroomManifest(room);
  const request: DutyExecutionRequest = {
    trigger: 'authorized_request', room_id: room, runtime_room_id: 'room_fixture_duty',
    request_id: 'request_fixture', brief: 'Review the selected synthetic material.',
    materials_and_permissions: 'Synthetic fixture, private review only.', expected_lease_generation: 7,
  };
  const completed = new Map<string, DutyStageReceipt>();
  let issued = 0, reconciled = 0, commits = 0, fenceChecks = 0;
  let reconcileOnly = false, revokeAfterExecute = false;
  const result = (evidence: DutyStageReceipt['evidence_kind']) => ({
    summary: 'Synthetic original reviewed.', evidence_kind: evidence,
    output: { fixture: true, accepted: 'original' }, checks_passed: true,
  });
  const provider: DutyArchetypeProvider = {
    async executeStage(input) { issued++; return result(input.stage.evidence); },
    async reconcileStage(input) { reconciled++; return result(input.stage.evidence); },
  };
  const journal: DutyStageJournal = {
    acquire(stage) {
      const receipt = completed.get(stage.id);
      if (receipt) return { kind: 'completed', receipt: structuredClone(receipt) };
      if (requiresHumanEvidence(stage)) return { kind: 'wait' };
      return {
        kind: reconcileOnly ? 'reconcile' : 'issue',
        attempt: {
          attempt_id: 'attempt_' + stage.id, request_id: request.request_id,
          idempotency_key: 'original_' + stage.id, runtime_room_id: request.runtime_room_id!,
          lease_generation: 7,
        },
      };
    },
    commit(stage, _work, receipt) { commits++; completed.set(stage.id, structuredClone(receipt)); },
  };
  const lifecycleFence = {
    assertRunning(roomId: string, expected?: number) {
      fenceChecks++;
      assert.equal(roomId, request.runtime_room_id);
      assert.equal(expected, 7);
      if (revokeAfterExecute && issued) throw new DutyRuntimeError('ROOM_NOT_RUNNING', 403);
      return 7;
    },
  };
  return {
    manifest, request, provider, journal, lifecycleFence,
    run: () => executeBackroomDuty(manifest, request, { provider, journal, lifecycleFence }),
    reconcile: () => { reconcileOnly = true; },
    revoke: () => { revokeAfterExecute = true; },
    counts: () => ({ issued, reconciled, commits, fenceChecks }),
  };
}

test('all 111 public manifests retain valid content digests without installed room identities', async () => {
  const catalogue = loadBackroomCatalogue();
  assert.equal(catalogue.manifests.length, 111);
  assert.equal(new Set(catalogue.manifests.map(m => m.campus_id)).size, 11);
  assert.equal(catalogue.automatic_runs, false);
  assert.equal(catalogue.offers_enabled, false);
  for (const manifest of catalogue.manifests) {
    assert.equal(manifest.native_target_room_id, null);
    assert.match(manifest.source_manifest_sha256, /^[a-f0-9]{64}$/);
    assert.equal(await verifyManifestDigest(manifest), manifest.manifest_sha256);
  }
});

test('changed manifest bytes cannot execute using the original published digest', async () => {
  const f = fixture();
  const changed: BackroomManifest = structuredClone(f.manifest);
  changed.custodian.duties.push('Unapproved extra duty');
  await assert.rejects(() => executeBackroomDuty(changed, f.request, f), /MANIFEST_DIGEST_MISMATCH/);
  assert.equal(f.counts().issued, 0);
  assert.equal(f.counts().fenceChecks, 0);
});

test('retained journal receipts recover identical work without another provider execution', async () => {
  const f = fixture();
  const first = await f.run();
  const recovered = await f.run();
  assert.equal(first.status, 'completed');
  assert.equal(first.verification_passed, true);
  assert.deepEqual(recovered, first);
  assert.equal(f.counts().issued, 1);
  assert.equal(f.counts().commits, 1);
});

test('a corrupt retained journal receipt is a binding mismatch, not verified work', async () => {
  const f = fixture();
  const first = await f.run();
  assert.equal(first.status, 'completed');
  for (const corrupt of [
    (receipt: DutyStageReceipt) => { receipt.artifact_sha256 = '0'.repeat(64); },
    (receipt: DutyStageReceipt) => { receipt.output = {}; },
    (receipt: DutyStageReceipt) => { receipt.summary = 'Forged summary.'; },
    (receipt: DutyStageReceipt) => { receipt.role_name = 'Forged role'; },
  ]) {
    const journal: DutyStageJournal = {
      acquire(stage) {
        const work = f.journal.acquire(stage);
        if (work.kind === 'completed') corrupt(work.receipt);
        return work;
      },
      commit(stage, work, receipt) { f.journal.commit(stage, work, receipt); },
    };
    await assert.rejects(
      () => executeBackroomDuty(f.manifest, f.request, { ...f, journal }),
      /DUTY_STAGE_BINDING_CHANGED/,
    );
  }
  assert.equal(f.counts().issued, 1, 'corrupt receipts never trigger another provider execution');
});

test('an uncertain original uses reconciliation instead of issuing another attempt', async () => {
  const f = fixture();
  f.reconcile();
  const recovered = await f.run();
  assert.equal(recovered.status, 'completed');
  assert.equal(f.counts().issued, 0);
  assert.equal(f.counts().reconciled, 1);
});

test('a changed lifecycle fence prevents the provider result from being committed', async () => {
  const f = fixture();
  f.revoke();
  await assert.rejects(() => f.run(), /ROOM_NOT_RUNNING/);
  assert.equal(f.counts().issued, 1);
  assert.equal(f.counts().commits, 0);
});

test('a human stage waits for evidence instead of synthesizing that contribution', async () => {
  const f = fixture('SIDECAR-08');
  const result = await f.run();
  assert.equal(result.status, 'awaiting_human');
  assert.equal(result.verification_passed, false);
  assert.equal(result.pending_human_stage?.stage_id, f.manifest.native_stages[0].id);
  assert.equal(result.stage_receipts.length, 0);
  assert.equal(f.counts().issued, 0);
});

test('preview archetype handlers cannot be mistaken for verified provider work', async () => {
  const f = fixture();
  const result = await executeBackroomDuty(f.manifest, f.request, {
    ...f, provider: createDefaultArchetypeProvider(),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.verification_passed, false);
  assert.equal(result.stage_receipts[0].output.preview_only, true);
  assert.equal(result.stage_receipts[0].checks_passed, false);
});

test('automatic work, caller supplied resume and missing journals fail before provider effects', async () => {
  for (const trigger of ['idle_tick', 'owner_resume'] as const) {
    const f = fixture();
    await assert.rejects(() => executeBackroomDuty(f.manifest, { ...f.request, trigger }, f),
      trigger === 'idle_tick' ? /AUTOMATIC_RUNS_DISABLED/ : /DUTY_RESUME_REQUIRED/);
    assert.equal(f.counts().issued, 0);
  }
  const f = fixture();
  await assert.rejects(() => executeBackroomDuty(f.manifest, f.request, {
    provider: f.provider, lifecycleFence: f.lifecycleFence,
  }), /DUTY_JOURNAL_REQUIRED/);
  assert.equal(f.counts().issued, 0);
});

test('resolving effective stages does not hand out the manifest stage list', () => {
  const f = fixture('SIDECAR-08');
  const originalLength = f.manifest.native_stages.length;
  const originalId = f.manifest.native_stages[0].id;
  const stages = resolveEffectiveStages(f.manifest);
  stages[0].id = 'rewritten-stage';
  stages.push({ ...stages[0], id: 'injected-stage' });
  assert.equal(f.manifest.native_stages.length, originalLength);
  assert.equal(f.manifest.native_stages[0].id, originalId);
});
