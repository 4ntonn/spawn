import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL,
  sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import { prepareModelRequest } from '../src/wire.ts';

const model = {
  id: MODEL_ID,
  name: MODEL_ID,
  api: WIRE_PROTOCOL,
  provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384,
  maxTokens: 2048,
} as unknown as Model<Api>;

async function makeBinding(): Promise<{ binding: NativeWorkBinding; hash: string }> {
  const digest = await sha256('wire-options-fixture');
  const binding: NativeWorkBinding = {
    version: 'spawn.native-runtime-binding.v1',
    binding_ref: 'binding_wire_options',
    tenant_id: 'tenant_1',
    room_id: 'room_1',
    work_id: 'work_1',
    command_id: 'command_1',
    actor_id: 'actor_1',
    authority_ref: 'authority_1',
    accepted_plan_hash: digest,
    accepted_quote_hash: digest,
    budget_root_id: 'budget_1',
    runtime_version: RUNTIME_VERSION,
    tool_version: TOOL_VERSION,
    transport: 'synthetic',
    gateway_protocol: WIRE_PROTOCOL,
    model_id: MODEL_ID,
    max_output_tokens: 512,
    deadline_ms: Date.now() + 60_000,
    message: 'Run bounded check.',
  };
  return { binding, hash: digest };
}

function baseContext(): TranscriptContext {
  return normalizeContext({
    systemPrompt: 'System instructions.',
    messages: [{ role: 'user', content: 'Hello', timestamp: 0 }],
  });
}

// A getter that answers the qualified value for the first `checks` reads and
// a value the gate refuses afterwards. With `checks` set to the number of
// reads the validation makes, any later read lands an unchecked value.
function shifting(key: string, good: unknown, bad: unknown, checks: number): { options: SimpleStreamOptions; reads: () => number } {
  let reads = 0;
  const options = Object.defineProperty({}, key, {
    enumerable: true,
    get() {
      reads += 1;
      return reads <= checks ? good : bad;
    },
  }) as SimpleStreamOptions;
  return { options, reads: () => reads };
}

test('prepareModelRequest puts the tool_choice it checked on the wire, not a later getter value', async () => {
  const { binding, hash } = await makeBinding();
  const { options, reads } = shifting('toolChoice', 'auto', 'required', 2);
  const request = await prepareModelRequest(binding, hash, 'root', model, baseContext(), options);
  assert.equal((JSON.parse(request.wire_text) as { tool_choice?: unknown }).tool_choice, 'auto');
  assert.equal(reads(), 1);
});

test('prepareModelRequest puts the temperature it checked on the wire, not a later getter value', async () => {
  const { binding, hash } = await makeBinding();
  const { options, reads } = shifting('temperature', 1, 7, 4);
  const request = await prepareModelRequest(binding, hash, 'root', model, baseContext(), options);
  assert.equal((JSON.parse(request.wire_text) as { temperature?: unknown }).temperature, 1);
  assert.equal(reads(), 1);
});

test('prepareModelRequest puts the max_tokens it checked on the wire, not a later getter value', async () => {
  const { binding, hash } = await makeBinding();
  const { options, reads } = shifting('maxTokens', 64, -1, 3);
  const request = await prepareModelRequest(binding, hash, 'root', model, baseContext(), options);
  assert.equal((JSON.parse(request.wire_text) as { max_tokens?: unknown }).max_tokens, 64);
  assert.equal(reads(), 1);
});

test('prepareModelRequest rejects revoked-proxy or throwing-getter options as NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED', async () => {
  const { binding, hash } = await makeBinding();
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwing = (key: string) => Object.defineProperty({}, key, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  for (const bad of [revoked, throwing('apiKey'), throwing('temperature'), throwing('toolChoice'), throwing('maxTokens')]) {
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, baseContext(), bad as SimpleStreamOptions),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED',
    );
  }
});

test('prepareModelRequest still refuses out-of-range option values', async () => {
  const { binding, hash } = await makeBinding();
  const cases: [SimpleStreamOptions, string][] = [
    [{ maxTokens: 0 }, 'NATIVE_TOKEN_LIMIT_INVALID'],
    [{ temperature: 2.5 }, 'NATIVE_TEMPERATURE_INVALID'],
    [{ toolChoice: 'required' } as unknown as SimpleStreamOptions, 'NATIVE_TOOL_CHOICE_INVALID'],
  ];
  for (const [options, code] of cases) {
    await assert.rejects(prepareModelRequest(binding, hash, 'root', model, baseContext(), options), new RegExp(code));
  }
  const request = await prepareModelRequest(binding, hash, 'root', model, baseContext(),
    { maxTokens: 9999, temperature: 0.5, toolChoice: 'none' } as SimpleStreamOptions);
  const wire = JSON.parse(request.wire_text) as Record<string, unknown>;
  assert.equal(wire.max_tokens, 512);
  assert.equal(wire.temperature, 0.5);
  assert.equal(wire.tool_choice, 'none');
});
