import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import {
  privateAgentConversation,
  privateAgentConversationSelector,
} from '../src/private-agent-contract.ts';
import { privateAgentSelectorSchema } from '../src/private-agent-schemas.ts';

const base = {
  owner_id: 'owner',
  project_id: 'project',
  room_id: 'room',
  run_id: 'run',
};

test('privateAgentConversationSelector round-trips every safe positive run_epoch admitted by privateAgentSelectorSchema', () => {
  for (const run_epoch of [
    1,
    999_999_999_999_999,
    1_000_000_000_000_000,
    Number.MAX_SAFE_INTEGER,
  ]) {
    const selector = v.parse(privateAgentSelectorSchema, {
      ...base,
      run_epoch,
    });
    const conversationId = privateAgentConversation(selector);
    assert.deepEqual(
      privateAgentConversationSelector(conversationId),
      selector,
      `run_epoch=${run_epoch}`,
    );
  }
});

test('privateAgentConversationSelector rejects unsafe, zero, malformed epochs and non-string inputs with PRIVATE_ROOM_RUNTIME_SCOPE_INVALID', () => {
  for (const bad of [
    'spawn-private-v1~owner~project~room~run~0',
    'spawn-private-v1~owner~project~room~run~01',
    'spawn-private-v1~owner~project~room~run~-1',
    'spawn-private-v1~owner~project~room~run~9007199254740992',
    'spawn-private-v1~owner~project~room~run~9999999999999999',
    'spawn-private-v1~owner~project~room~run~10000000000000000',
    'spawn-private-v1~owner~project~room~run~1~extra',
    'spawn-private-v2~owner~project~room~run~1',
  ]) {
    assert.throws(
      () => privateAgentConversationSelector(bad),
      /^Error: PRIVATE_ROOM_RUNTIME_SCOPE_INVALID$/,
      bad,
    );
  }
  for (const nonString of [null, undefined, 123, {}]) {
    assert.throws(
      () => privateAgentConversationSelector(nonString as unknown as string),
      /^Error: PRIVATE_ROOM_RUNTIME_SCOPE_INVALID$/,
    );
  }
});
