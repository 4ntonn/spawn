import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import {
  PRIVATE_AGENT_OWNER,
  PRIVATE_AGENT_PROTOCOL,
  privateAgentConversation,
  type PrivateAgentAdmission,
  type PrivateAgentAuthority,
  type PrivateAgentBinding,
} from '../src/private-agent-contract.ts';
import { PrivateAgentBridge } from '../src/private-agent-bridge.ts';

const selector = {
  owner_id: 'owner',
  project_id: 'project',
  room_id: 'room',
  run_id: 'run',
  run_epoch: 1,
};

async function fixture(
  deadlineMs: number,
  recorded: PrivateAgentAdmission | null,
) {
  const payload = {
    version: PRIVATE_AGENT_PROTOCOL,
    runtime_owner: PRIVATE_AGENT_OWNER,
    selector,
    owner_hash: await sha256('owner'),
    binding_ref: 'binding',
    conversation_id: privateAgentConversation(selector),
    delivery_key: 'delivery',
    deadline_ms: deadlineMs,
  };
  const binding: PrivateAgentBinding = {
    ...payload,
    binding_hash: await sha256(canonicalJson(payload)),
  };
  let dispatches = 0;
  let admissions = 0;
  const native: PrivateAgentAuthority = {
    resolve: async () => binding,
    resolveConversation: async () => binding,
    admitted: async () => {
      admissions++;
    },
    admission: async () => recorded,
    stop: async () => {},
    execute: async () => {
      throw new Error('execute must not run from the bridge');
    },
  };
  const bridge = new PrivateAgentBridge(native, () => ({
    async dispatch() {
      dispatches++;
      return {
        submissionId: 'submission',
        acceptedAt: '2026-11-23T00:00:00Z',
        uid: 'uid',
      };
    },
    async read() {
      return {};
    },
    async abort() {},
  }));
  return { bridge, dispatches: () => dispatches, admissions: () => admissions };
}

test('an expired private binding does not dispatch fresh work', async () => {
  const f = await fixture(Date.now() - 1_000, null);
  await assert.rejects(
    f.bridge.send(selector),
    /PRIVATE_ROOM_RUNTIME_DEADLINE_EXCEEDED/,
  );
  assert.equal(f.dispatches(), 0);
  assert.equal(f.admissions(), 0);
});

test('an expired private binding still returns its recorded admission', async () => {
  const recorded = {
    submissionId: 'original',
    acceptedAt: '2026-11-23T00:00:00Z',
    uid: 'uid',
    deduplicated: true,
  };
  const f = await fixture(Date.now() - 1_000, recorded);
  assert.deepEqual(await f.bridge.send(selector), recorded);
  assert.equal(f.dispatches(), 0);
});

test('a live private binding still dispatches', async () => {
  const f = await fixture(Date.now() + 120_000, null);
  const receipt = await f.bridge.send(selector);
  assert.equal(receipt.submissionId, 'submission');
  assert.equal(f.dispatches(), 1);
  assert.equal(f.admissions(), 1);
});
