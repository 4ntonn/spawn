import assert from 'node:assert/strict';
import test from 'node:test';
import type { NativeResearchAuthority, NativeResearchSelector } from '../src/native-research-contract.ts';
import type { RuntimeConversation } from '../src/bridge.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';

const valid = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };

// Each value is plain data, so it survives the Workers RPC structured clone unchanged.
const malformed: [string, unknown][] = [
  ['a missing run_id', { owner_id: valid.owner_id, project_id: valid.project_id }],
  ['an extra field', { ...valid, extra: 'nope' }],
  ['a component containing the "~" separator', { ...valid, run_id: 'bad~run' }],
  ['an empty component', { ...valid, owner_id: '' }],
  ['a numeric component', { ...valid, project_id: 7 }],
  ['a string instead of an object', 'native_owner~native_project~native_run'],
  ['an array', [valid.owner_id, valid.project_id, valid.run_id]],
];

function bridge() {
  const calls: string[] = [];
  const authority = {
    resolve: async () => { calls.push('resolve'); throw new Error('unexpected resolve'); },
    prepare: async () => { calls.push('prepare'); },
    admitted: async () => { calls.push('admitted'); },
    admission: async () => { calls.push('admission'); return null; },
    stop: async () => { calls.push('stop'); },
  } as unknown as NativeResearchAuthority;
  const conversation = ((id: string) => {
    calls.push(`conversation:${id}`);
    return { dispatch: async () => ({}), read: async () => ({}), abort: async () => {} };
  }) as unknown as (id: string) => RuntimeConversation;
  return { bridge: new NativeResearchBridge(authority, conversation), calls };
}

for (const [name, selector] of malformed) {
  test(`NativeResearchBridge refuses a selector with ${name} as NATIVE_RESEARCH_SELECTOR_INVALID, like the v1 bridge's bindingRef check`, async () => {
    const { bridge: b, calls } = bridge();
    for (const operation of ['send', 'read', 'abort'] as const) {
      await assert.rejects(b[operation](selector as NativeResearchSelector), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'NATIVE_RESEARCH_SELECTOR_INVALID');
        return true;
      });
    }
    assert.deepEqual(calls, []);
  });
}
