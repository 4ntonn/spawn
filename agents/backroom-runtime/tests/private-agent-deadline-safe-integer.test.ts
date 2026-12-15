import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import {
  PRIVATE_AGENT_OWNER,
  PRIVATE_AGENT_PROTOCOL,
  privateAgentConversation,
} from '../src/private-agent-contract.ts';
import { parsePrivateAgentBinding } from '../src/private-agent-schemas.ts';

async function binding(deadlineMs: number) {
  const selector = {
    owner_id: 'owner',
    project_id: 'project',
    room_id: 'room',
    run_id: 'run',
    run_epoch: 1,
  };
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
  return { ...payload, binding_hash: await sha256(canonicalJson(payload)) };
}

test('a private-agent binding deadline must be a safe integer', async () => {
  const valid = await binding(2_000_000);
  assert.equal((await parsePrivateAgentBinding(valid)).deadline_ms, 2_000_000);
  await assert.rejects(parsePrivateAgentBinding(await binding(2 ** 63)));
  await assert.rejects(
    parsePrivateAgentBinding(await binding(Number.MAX_SAFE_INTEGER + 2)),
  );
});
