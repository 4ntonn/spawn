import {
  getCurrentSystemPrompt, getCurrentTools,
  type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  MAX_RESPONSE_BYTES, MAX_WIRE_BYTES, MODEL_ID, PROVIDER_ID, SUMMARY_MODEL_ID,
  WIRE_PROTOCOL, canonicalJson, requireCondition, sha256,
  type NativeModelRequest, type NativeWorkBinding,
} from './contracts.ts';

const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function readDenseParts(content: unknown, code: string): unknown[] {
  requireCondition(Array.isArray(content), code);
  const len = content.length;
  const items: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const desc = Object.getOwnPropertyDescriptor(content, String(i));
    requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, code);
    items.push(desc.value);
  }
  return items;
}

function textContent(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === 'string') return content;
  const parts = readDenseParts(content, 'NATIVE_TEXT_CONTENT_REQUIRED');
  const texts: string[] = [];
  for (const part of parts) {
    requireCondition(part !== null && typeof part === 'object' && !Array.isArray(part),
      'NATIVE_TEXT_CONTENT_REQUIRED');
    const typeDesc = Object.getOwnPropertyDescriptor(part, 'type');
    const textDesc = Object.getOwnPropertyDescriptor(part, 'text');
    requireCondition(typeDesc !== undefined && 'value' in typeDesc && typeDesc.value === 'text' &&
      textDesc !== undefined && 'value' in textDesc && typeof textDesc.value === 'string',
    'NATIVE_TEXT_CONTENT_REQUIRED');
    texts.push(textDesc.value);
  }
  return texts.join('\n');
}

// Provider bodies and tool arguments are untrusted wire data. A malformed JSON
// payload must fail with the same contract error as any other invalid response,
// not surface a raw SyntaxError that bypasses the native failure taxonomy.
function parseWireJson(text: string, code: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(code);
  }
}

function readSystemSections(rawSections: unknown, code: string): Record<string, string | null> | undefined {
  if (rawSections === undefined) return undefined;
  requireCondition(rawSections !== null && typeof rawSections === 'object' && !Array.isArray(rawSections), code);
  const sections: Record<string, string | null> = Object.create(null);
  for (const key of Object.keys(rawSections)) {
    const desc = Object.getOwnPropertyDescriptor(rawSections, key);
    requireCondition(
      desc !== undefined && 'value' in desc && desc.enumerable && (desc.value === null || typeof desc.value === 'string'),
      code,
    );
    sections[key] = desc.value;
  }
  return sections;
}

export async function prepareModelRequest(binding: NativeWorkBinding, bindingHash: string,
  callSite: string, model: Model<Api>, context: TranscriptContext,
  options?: SimpleStreamOptions): Promise<NativeModelRequest> {
  requireCondition(
    model !== null && typeof model === 'object' && !Array.isArray(model) &&
    model.provider === PROVIDER_ID && model.api === WIRE_PROTOCOL &&
    [MODEL_ID, SUMMARY_MODEL_ID].includes(model.id as typeof MODEL_ID),
    'NATIVE_MODEL_NOT_QUALIFIED',
  );
  requireCondition(options === undefined || (options !== null && typeof options === 'object' && !Array.isArray(options)),
    'NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED');
  const opts = options as (SimpleStreamOptions & {
    onProviderStreamEvent?: unknown;
    metadata?: unknown;
    thinkingBudgets?: unknown;
  }) | undefined;
  requireCondition(opts?.apiKey === undefined && opts?.fetch === undefined && opts?.env === undefined &&
    opts?.headers === undefined && opts?.onPayload === undefined && opts?.onResponse === undefined &&
    opts?.onProviderStreamEvent === undefined && opts?.samplingParams === undefined &&
    opts?.reasoning === undefined && opts?.deferred === undefined && opts?.metadata === undefined &&
    opts?.thinkingBudgets === undefined, 'NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED');
  requireCondition(opts?.maxTokens === undefined ||
    (Number.isSafeInteger(opts.maxTokens) && opts.maxTokens > 0), 'NATIVE_TOKEN_LIMIT_INVALID');
  requireCondition(opts?.temperature === undefined ||
    (Number.isFinite(opts.temperature) && opts.temperature >= 0 && opts.temperature <= 2),
  'NATIVE_TEMPERATURE_INVALID');
  requireCondition(opts?.toolChoice === undefined || opts.toolChoice === 'auto' || opts.toolChoice === 'none',
    'NATIVE_TOOL_CHOICE_INVALID');
  requireCondition(context !== null && typeof context === 'object' && !Array.isArray(context),
    'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
  const snapshotMessages = readDenseParts(context.messages, 'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED') as TranscriptContext['messages'];
  for (const item of snapshotMessages) {
    requireCondition(item !== null && typeof item === 'object' && !Array.isArray(item),
      'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
  }
  const systemMessages: TranscriptContext['messages'] = [];
  for (const message of snapshotMessages) {
    if (message.role !== 'system') continue;
    let text: string;
    let sections: Record<string, string | null> | undefined;
    let ts: unknown;
    try {
      text = textContent((message as { content: unknown }).content as string | readonly { type: string; text?: string }[]);
      sections = readSystemSections((message as { sections?: unknown }).sections, 'NATIVE_TEXT_CONTENT_REQUIRED');
      ts = (message as { timestamp?: unknown }).timestamp;
    } catch (error) {
      if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
      throw new Error('NATIVE_TEXT_CONTENT_REQUIRED');
    }
    systemMessages.push({
      role: 'system',
      content: text,
      ...(sections !== undefined ? { sections } : {}),
      timestamp: typeof ts === 'number' ? ts : 0,
    });
  }
  let rawTools: ReturnType<typeof getCurrentTools>;
  try {
    rawTools = getCurrentTools(snapshotMessages);
  } catch {
    throw new Error('NATIVE_TOOL_PARAMETERS_INVALID');
  }
  let system: string;
  try {
    system = getCurrentSystemPrompt(systemMessages);
  } catch {
    throw new Error('NATIVE_TEXT_CONTENT_REQUIRED');
  }
  const messages: unknown[] = system ? [{ role: 'system', content: system }] : [];
  const declaredCallIds = new Set<string>();
  for (const message of snapshotMessages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') messages.push({ role: 'user', content: textContent(message.content) });
    else if (message.role === 'toolResult') {
      requireCondition(typeof message.toolCallId === 'string' && TOOL_CALL_ID_PATTERN.test(message.toolCallId),
        'NATIVE_TOOL_CALL_ID_INVALID');
      if (!declaredCallIds.has(message.toolCallId)) continue;
      // One declared call takes one result; a duplicate result for the same
      // id is an orphan, and the id may be declared again by a later turn.
      declaredCallIds.delete(message.toolCallId);
      messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: textContent(message.content) });
    } else if (message.role === 'assistant') {
      // A turn that ended in an error or an abort is not a reply. The provider
      // below records every refused call as such a turn with no content, and
      // pi-ai's own serializers leave these turns out of the next request.
      if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
      const parts = readDenseParts(message.content, 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
      const texts: string[] = [];
      const calls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];
      const callIds = new Set<string>();
      for (const part of parts) {
        requireCondition(part !== null && typeof part === 'object' && !Array.isArray(part),
          'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
        const typeDesc = Object.getOwnPropertyDescriptor(part, 'type');
        requireCondition(typeDesc !== undefined && 'value' in typeDesc, 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
        const partType = typeDesc.value;
        if (partType === 'text') {
          const textDesc = Object.getOwnPropertyDescriptor(part, 'text');
          requireCondition(textDesc !== undefined && 'value' in textDesc && typeof textDesc.value === 'string',
            'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          texts.push(textDesc.value);
        } else if (partType === 'toolCall') {
          const idDesc = Object.getOwnPropertyDescriptor(part, 'id');
          const nameDesc = Object.getOwnPropertyDescriptor(part, 'name');
          const argsDesc = Object.getOwnPropertyDescriptor(part, 'arguments');
          requireCondition(idDesc !== undefined && 'value' in idDesc && typeof idDesc.value === 'string' &&
            nameDesc !== undefined && 'value' in nameDesc && typeof nameDesc.value === 'string' &&
            argsDesc !== undefined && 'value' in argsDesc,
          'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          requireCondition(TOOL_CALL_ID_PATTERN.test(idDesc.value) && !callIds.has(idDesc.value) && !declaredCallIds.has(idDesc.value),
            'NATIVE_TOOL_CALL_ID_INVALID');
          callIds.add(idDesc.value);
          requireCondition(TOOL_NAME_PATTERN.test(nameDesc.value), 'NATIVE_TOOL_NAME_INVALID');
          requireCondition(argsDesc.value !== null && typeof argsDesc.value === 'object' && !Array.isArray(argsDesc.value),
            'NATIVE_TOOL_ARGUMENTS_INVALID');
          calls.push({
            id: idDesc.value,
            type: 'function',
            function: { name: nameDesc.value, arguments: canonicalJson(argsDesc.value) },
          });
        } else {
          throw new Error('NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
        }
      }
      const text = texts.join('\n');
      // The chat-completions wire refuses an assistant message that has neither
      // content nor tool calls, so a turn with nothing to replay is left out.
      if (!text && !calls.length) continue;
      for (const id of callIds) declaredCallIds.add(id);
      messages.push({ role: 'assistant', content: text || null,
        ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      throw new Error('NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
    }
  }
  const tools = rawTools.map(tool => {
    requireCondition(tool !== null && typeof tool === 'object' && !Array.isArray(tool), 'NATIVE_TOOL_PARAMETERS_INVALID');
    requireCondition(typeof tool.name === 'string' && TOOL_NAME_PATTERN.test(tool.name),
      'NATIVE_TOOL_NAME_INVALID');
    requireCondition(typeof tool.description === 'string' &&
      tool.parameters !== null && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters),
    'NATIVE_TOOL_PARAMETERS_INVALID');
    return { type: 'function', function: {
      name: tool.name, description: tool.description, parameters: tool.parameters,
    } };
  });
  const wireText = canonicalJson({ model: model.id, messages,
    max_tokens: Math.min(binding.max_output_tokens, options?.maxTokens ?? binding.max_output_tokens),
    ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options?.toolChoice === undefined ? {} : { tool_choice: options.toolChoice }),
    stream: false, ...(tools.length ? { tools } : {}),
    provider: { allow_fallbacks: false },
  });
  const wireBytes = new TextEncoder().encode(wireText).byteLength;
  requireCondition(wireBytes <= MAX_WIRE_BYTES, 'NATIVE_REQUEST_TOO_LARGE');
  const wireHash = await sha256(wireText);
  const purpose = model.id === SUMMARY_MODEL_ID ? 'compaction' : 'agent';
  const semanticSite = `${callSite}/${purpose}`;
  return {
    protocol: WIRE_PROTOCOL, binding_ref: binding.binding_ref, binding_hash: bindingHash,
    work_id: binding.work_id, command_id: binding.command_id, call_site: semanticSite,
    request_key: await sha256(canonicalJson({ work: binding.work_id, command: binding.command_id,
      actor: binding.actor_id, call_site: semanticSite, wire_sha256: wireHash })),
    wire_text: wireText, wire_sha256: wireHash, wire_bytes: wireBytes, deadline_ms: binding.deadline_ms,
  };
}

export function assistantFromResponse(rawText: string, model: Model<Api>, httpStatus = 200): AssistantMessage {
  requireCondition(typeof rawText === 'string', 'NATIVE_RESPONSE_INVALID');
  requireCondition(new TextEncoder().encode(rawText).byteLength <= MAX_RESPONSE_BYTES, 'NATIVE_RESPONSE_TOO_LARGE');
  const raw = parseWireJson(rawText, 'NATIVE_RESPONSE_INVALID');
  if (httpStatus === 400 && raw?.error?.code === 'context_length_exceeded') {
    const responseId = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : undefined;
    return { role: 'assistant', content: [], api: WIRE_PROTOCOL, provider: PROVIDER_ID, model: model.id,
      responseId, stopReason: 'error',
      errorMessage: `NATIVE_CONTEXT_LENGTH_EXCEEDED: maximum context length is ${model.contextWindow} tokens`,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 0 };
  }
  requireCondition(Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus < 300, 'NATIVE_PROVIDER_REJECTED');
  requireCondition(raw && typeof raw === 'object' && !Array.isArray(raw) &&
    typeof raw.id === 'string' && raw.id.length > 0 &&
    raw.model === model.id && Array.isArray(raw.choices) && raw.choices.length === 1,
    'NATIVE_RESPONSE_INVALID');
  const choice = raw.choices[0];
  requireCondition(choice && typeof choice === 'object' && !Array.isArray(choice), 'NATIVE_RESPONSE_INVALID');
  const value = choice.message;
  requireCondition(value && typeof value === 'object' && !Array.isArray(value) && value.role === 'assistant' &&
    (value.content === null || typeof value.content === 'string'), 'NATIVE_RESPONSE_INVALID');
  const content: AssistantMessage['content'] = value.content ? [{ type: 'text', text: value.content }] : [];
  if (value.tool_calls !== undefined) {
    requireCondition(Array.isArray(value.tool_calls) && value.tool_calls.length <= 8, 'NATIVE_TOOL_CALLS_INVALID');
    const ids = new Set<string>();
    for (const call of value.tool_calls) {
      requireCondition(call?.type === 'function' && typeof call.id === 'string' &&
        typeof call.function?.name === 'string' && typeof call.function.arguments === 'string',
        'NATIVE_TOOL_CALL_INVALID');
      requireCondition(TOOL_CALL_ID_PATTERN.test(call.id) && !ids.has(call.id),
        'NATIVE_TOOL_CALL_ID_INVALID');
      ids.add(call.id);
      requireCondition(TOOL_NAME_PATTERN.test(call.function.name), 'NATIVE_TOOL_NAME_INVALID');
      const args = parseWireJson(call.function.arguments, 'NATIVE_TOOL_ARGUMENTS_INVALID');
      requireCondition(args && typeof args === 'object' && !Array.isArray(args), 'NATIVE_TOOL_ARGUMENTS_INVALID');
      content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: args });
    }
  }
  requireCondition(['stop', 'length', 'tool_calls'].includes(choice.finish_reason), 'NATIVE_FINISH_REASON_INVALID');
  requireCondition((choice.finish_reason === 'tool_calls') === content.some(part => part.type === 'toolCall'),
    'NATIVE_FINISH_REASON_MISMATCH');
  requireCondition(raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage) &&
    ['prompt_tokens', 'completion_tokens'].every(key =>
      Number.isSafeInteger(raw.usage[key]) && raw.usage[key] >= 0) &&
    Number.isSafeInteger(raw.usage.prompt_tokens + raw.usage.completion_tokens), 'NATIVE_USAGE_REQUIRED');
  return {
    role: 'assistant', content, api: WIRE_PROTOCOL, provider: PROVIDER_ID, model: model.id,
    responseId: raw.id, stopReason: choice.finish_reason === 'tool_calls' ? 'toolUse' : choice.finish_reason,
    usage: { input: raw.usage.prompt_tokens, output: raw.usage.completion_tokens,
      cacheRead: 0, cacheWrite: 0, totalTokens: raw.usage.prompt_tokens + raw.usage.completion_tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 0,
  };
}
