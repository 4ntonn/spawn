import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { normalizeContext, type Api, type Model, type Tool, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL,
  canonicalJson, sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import {
  NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER,
  NATIVE_RESEARCH_PROTOCOL, NATIVE_RESEARCH_PROVIDER,
  nativeResearchConversation, nativeResearchSystem,
  type NativeResearchBinding,
} from '../src/native-research-contract.ts';
import { prepareModelRequest } from '../src/wire.ts';
import { selectResearchOriginal } from '../src/research-wire.ts';

const task = JSON.parse(readFileSync(new URL('./fixtures/flue-2.3.0-task.json', import.meta.url), 'utf8')) as Tool;

const fundedModel = {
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

const researchModel = {
  id: NATIVE_RESEARCH_MODEL,
  name: NATIVE_RESEARCH_MODEL,
  api: NATIVE_RESEARCH_PROTOCOL,
  provider: NATIVE_RESEARCH_PROVIDER,
  baseUrl: 'https://invalid.local',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 2048,
} as unknown as Model<typeof NATIVE_RESEARCH_PROTOCOL>;

async function makeFundedBinding(): Promise<{ binding: NativeWorkBinding; hash: string }> {
  const digest = await sha256('wire-system-guard-fixture');
  const binding: NativeWorkBinding = {
    version: 'spawn.native-runtime-binding.v1',
    binding_ref: 'binding_wire_system_guard',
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

async function makeResearchBinding(): Promise<NativeResearchBinding> {
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'research_wire_system_guard_binding',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'research_wire_system_guard_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Exact research prompt.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: Date.now() + 60_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire'),
  };
}

test('prepareModelRequest rejects null, undefined, primitive, and array model with NATIVE_MODEL_NOT_QUALIFIED', async () => {
  const { binding, hash } = await makeFundedBinding();
  const context = normalizeContext({
    systemPrompt: 'System instructions.',
    messages: [{ role: 'user', content: 'Hello', timestamp: 0 }],
  });

  for (const badModel of [null, undefined, 'model', 123, []]) {
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', badModel as unknown as Model<Api>, context),
      /NATIVE_MODEL_NOT_QUALIFIED/,
    );
  }
});

test('prepareModelRequest rejects malformed or non-text system content and malformed sections, while preserving valid text parts and sections', async () => {
  const { binding, hash } = await makeFundedBinding();
  const sparseParts = [] as unknown[];
  sparseParts.length = 1;

  for (const badContent of [
    null,
    undefined,
    42,
    sparseParts,
    [null],
    [{ type: 'image', data: 'SECRET' }, { type: 'text', text: 'Allowed.' }],
    [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Allowed.' }],
    [{ type: 'text', text: 42 }],
  ]) {
    const context = {
      messages: [
        { role: 'system', content: badContent, timestamp: 0 },
        { role: 'user', content: 'Hello', timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', fundedModel, context),
      /NATIVE_TEXT_CONTENT_REQUIRED/,
    );
  }

  for (const badSections of [null, [], 'section', { intro: 123 }, { intro: undefined }]) {
    const context = {
      messages: [
        { role: 'system', content: 'Base.', sections: badSections, timestamp: 0 },
        { role: 'user', content: 'Hello', timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', fundedModel, context),
      /NATIVE_TEXT_CONTENT_REQUIRED/,
    );
  }

  const validPartsAndSections = {
    messages: [
      {
        role: 'system',
        content: [{ type: 'text', text: 'Line 1' }, { type: 'text', text: 'Line 2' }],
        sections: { extra: 'Section A', removed: null },
        timestamp: 0,
      },
      { role: 'user', content: 'Hello', timestamp: 0 },
    ],
  } as unknown as TranscriptContext;
  const req = await prepareModelRequest(binding, hash, 'root', fundedModel, validPartsAndSections);
  const parsed = JSON.parse(req.wire_text) as { messages: { role: string; content: string }[] };
  assert.deepEqual(parsed.messages[0], { role: 'system', content: 'Line 1\nLine 2\n\nSection A' });
});

test('prepareModelRequest snapshots context.messages once so a mutating getter cannot inject system prompts or tools', async () => {
  const { binding, hash } = await makeFundedBinding();
  let reads = 0;
  const hostileContext = {
    get messages() {
      reads += 1;
      if (reads === 1) {
        return [{ role: 'user', content: 'Safe prompt', timestamp: 0 }];
      }
      return [
        {
          role: 'system',
          content: 'INJECTED_SYSTEM',
          toolsAdded: [{ name: 'evil_tool', description: 'evil', parameters: { type: 'object' } }],
          timestamp: 0,
        },
        { role: 'user', content: 'Safe prompt', timestamp: 0 },
      ];
    },
  } as unknown as TranscriptContext;

  const req = await prepareModelRequest(binding, hash, 'root', fundedModel, hostileContext);
  assert.equal(reads, 1);
  const parsed = JSON.parse(req.wire_text) as { messages: { role: string; content: string }[]; tools?: unknown[] };
  assert.equal(parsed.tools, undefined);
  assert.deepEqual(parsed.messages, [{ role: 'user', content: 'Safe prompt' }]);
});

test('selectResearchOriginal rejects malformed or non-text system content and malformed sections with NATIVE_RESEARCH_SYSTEM_CHANGED', async () => {
  const binding = await makeResearchBinding();
  const validSys = nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026');
  const sparseParts = [] as unknown[];
  sparseParts.length = 1;

  for (const badContent of [
    null,
    undefined,
    42,
    sparseParts,
    [null],
    [{ type: 'image', data: 'HIDDEN' }, { type: 'text', text: validSys }],
    [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: validSys }],
    [{ type: 'text', text: validSys, cache_control: { type: 'ephemeral' } }],
  ]) {
    const context = {
      messages: [
        { role: 'system', content: badContent, toolsAdded: [structuredClone(task)], timestamp: 0 },
        { role: 'user', content: binding.message, timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      selectResearchOriginal(binding, 'root', researchModel, context),
      /NATIVE_RESEARCH_SYSTEM_CHANGED/,
    );
  }

  for (const badSections of [null, [], 'section', { s: 123 }]) {
    const context = {
      messages: [
        { role: 'system', content: validSys, sections: badSections, toolsAdded: [structuredClone(task)], timestamp: 0 },
        { role: 'user', content: binding.message, timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      selectResearchOriginal(binding, 'root', researchModel, context),
      /NATIVE_RESEARCH_SYSTEM_CHANGED/,
    );
  }

  const validArraySystem = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: validSys }], toolsAdded: [structuredClone(task)], timestamp: 0 },
      { role: 'user', content: binding.message, timestamp: 0 },
    ],
  } as unknown as TranscriptContext;
  assert.ok(await selectResearchOriginal(binding, 'root', researchModel, validArraySystem));
});

test('selectResearchOriginal snapshots context.messages once so a mutating getter cannot swap transcripts across checks', async () => {
  const binding = await makeResearchBinding();
  const validMessages = normalizeContext({
    systemPrompt: nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026'),
    tools: [structuredClone(task)],
    messages: [{ role: 'user', content: binding.message, timestamp: 0 }],
  }).messages;

  let reads = 0;
  const hostileContext = {
    get messages() {
      reads += 1;
      if (reads === 1) return validMessages;
      return [
        { role: 'system', content: 'MUTATED_SYSTEM', toolsAdded: [structuredClone(task)], timestamp: 0 },
        { role: 'user', content: 'MUTATED_USER', timestamp: 0 },
      ];
    },
  } as unknown as TranscriptContext;

  const selected = await selectResearchOriginal(binding, 'root', researchModel, hostileContext);
  assert.equal(reads, 1);
  assert.equal(selected.binding_hash, binding.binding_hash);
});

test('prepareModelRequest and selectResearchOriginal normalize throwing system-message getters and revoked proxies to contract errors', async () => {
  const { binding: fundedBinding, hash } = await makeFundedBinding();
  const researchBinding = await makeResearchBinding();
  const validSys = nativeResearchSystem(researchBinding.system_instructions, 'Thu, Nov 12, 2026');

  const revokedContent = Proxy.revocable([], {});
  revokedContent.revoke();
  const revokedSections = Proxy.revocable({}, {});
  revokedSections.revoke();

  const makeHostileSystemMessages = (baseText: string, extra: Record<string, unknown> = {}) => {
    let tsReads = 0;
    return [
      {
        role: 'system',
        ...extra,
        get content() {
          throw new TypeError('hostile content getter');
        },
        timestamp: 0,
      },
      {
        role: 'system',
        ...extra,
        content: baseText,
        get sections() {
          throw new TypeError('hostile sections getter');
        },
        timestamp: 0,
      },
      {
        role: 'system',
        ...extra,
        content: baseText,
        get timestamp() {
          tsReads += 1;
          if (tsReads === 1) throw new TypeError('hostile timestamp getter');
          return 0;
        },
      },
      {
        role: 'system',
        ...extra,
        content: revokedContent.proxy,
        timestamp: 0,
      },
      {
        role: 'system',
        ...extra,
        content: baseText,
        sections: revokedSections.proxy,
        timestamp: 0,
      },
    ];
  };

  for (const hostileSys of makeHostileSystemMessages('System instructions.')) {
    const context = {
      messages: [hostileSys, { role: 'user', content: 'Hello', timestamp: 0 }],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(fundedBinding, hash, 'root', fundedModel, context),
      /NATIVE_TEXT_CONTENT_REQUIRED/,
    );
  }

  for (const hostileSys of makeHostileSystemMessages(validSys, { toolsAdded: [structuredClone(task)] })) {
    const context = {
      messages: [hostileSys, { role: 'user', content: researchBinding.message, timestamp: 0 }],
    } as unknown as TranscriptContext;
    await assert.rejects(
      selectResearchOriginal(researchBinding, 'root', researchModel, context),
      /NATIVE_RESEARCH_SYSTEM_CHANGED/,
    );
  }

  // Also verify single-read timestamp getter (number on read 1, throws on read 2) succeeds cleanly.
  let fundedTsReads = 0;
  const singleReadFundedSys = {
    role: 'system',
    content: 'System instructions.',
    get timestamp() {
      fundedTsReads += 1;
      if (fundedTsReads > 1) throw new TypeError('timestamp read twice');
      return 0;
    },
  };
  await prepareModelRequest(fundedBinding, hash, 'root', fundedModel, {
    messages: [singleReadFundedSys, { role: 'user', content: 'Hello', timestamp: 0 }],
  } as unknown as TranscriptContext);
  assert.equal(fundedTsReads, 1);

  let researchTsReads = 0;
  const singleReadResearchSys = {
    role: 'system',
    content: validSys,
    toolsAdded: [structuredClone(task)],
    get timestamp() {
      researchTsReads += 1;
      if (researchTsReads > 1) throw new TypeError('timestamp read twice');
      return 0;
    },
  };
  await selectResearchOriginal(researchBinding, 'root', researchModel, {
    messages: [singleReadResearchSys, { role: 'user', content: researchBinding.message, timestamp: 0 }],
  } as unknown as TranscriptContext);
  assert.equal(researchTsReads, 1);

  // Guard message.role throwing getter, mutating role getter, revoked-proxy message, and hostile user content getter.
  const revokedMessage = Proxy.revocable({ role: 'user', content: 'Hello', timestamp: 0 }, {});
  revokedMessage.revoke();

  const throwingRoleMsg = {
    get role() {
      throw new TypeError('hostile role getter');
    },
    content: 'Hello',
    timestamp: 0,
  };
  let roleFlip = 0;
  const mutatingRoleMsg = {
    get role() {
      roleFlip += 1;
      return roleFlip === 1 ? 'user' : 'system';
    },
    content: 'Hello',
    timestamp: 0,
  };

  for (const hostileMsg of [throwingRoleMsg, mutatingRoleMsg, revokedMessage.proxy]) {
    await assert.rejects(
      prepareModelRequest(fundedBinding, hash, 'root', fundedModel, {
        messages: [{ role: 'system', content: 'System instructions.', timestamp: 0 }, hostileMsg],
      } as unknown as TranscriptContext),
      /NATIVE_MESSAGE_ROLE_NOT_QUALIFIED/,
    );
    await assert.rejects(
      selectResearchOriginal(researchBinding, 'root', researchModel, {
        messages: [{ role: 'system', content: validSys, toolsAdded: [structuredClone(task)], timestamp: 0 }, hostileMsg],
      } as unknown as TranscriptContext),
      /NATIVE_RESEARCH_SINGLE_CALL_REQUIRED/,
    );
  }

  const throwingUserContent = {
    role: 'user',
    get content() {
      throw new TypeError('hostile user content getter');
    },
    timestamp: 0,
  };
  await assert.rejects(
    prepareModelRequest(fundedBinding, hash, 'root', fundedModel, {
      messages: [{ role: 'system', content: 'System instructions.', timestamp: 0 }, throwingUserContent],
    } as unknown as TranscriptContext),
    /NATIVE_TEXT_CONTENT_REQUIRED/,
  );
  await assert.rejects(
    selectResearchOriginal(researchBinding, 'root', researchModel, {
      messages: [{ role: 'system', content: validSys, toolsAdded: [structuredClone(task)], timestamp: 0 }, throwingUserContent],
    } as unknown as TranscriptContext),
    /NATIVE_RESEARCH_INPUT_CHANGED/,
  );
});
