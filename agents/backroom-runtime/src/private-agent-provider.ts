import * as v from 'valibot';
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  createAssistantMessageEventStream,
  createProvider,
  type AssistantMessage,
  type Provider,
  type ProviderStreams,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { canonicalJson, requireCondition, sha256 } from './contracts.ts';
import { nativeExecutionContext } from './execution-context.ts';
import {
  NATIVE_RESEARCH_EMPTY_ROSTER,
  NATIVE_RESEARCH_FRAMEWORK_TOOL_HASH,
} from './native-research-contract.ts';
import {
  PRIVATE_AGENT_MODEL,
  PRIVATE_AGENT_PROTOCOL,
  PRIVATE_AGENT_PROVIDER,
  PRIVATE_AGENT_SYSTEM,
  PRIVATE_AGENT_MESSAGE,
  PRIVATE_AGENT_STATUS,
  type PrivateAgentAuthority,
} from './private-agent-contract.ts';
import {
  parsePrivateAgentBinding,
  privateAgentReceiptSchema,
} from './private-agent-schemas.ts';

export function privateAgentProvider(
  authority: () => PrivateAgentAuthority,
): Provider {
  const stream: ProviderStreams['stream'] = (model, context, options) => {
    const output = createAssistantMessageEventStream(),
      execution = nativeExecutionContext();
    void (async () => {
      requireCondition(
        execution.callSite === 'root' &&
          model.id === PRIVATE_AGENT_MODEL &&
          model.api === PRIVATE_AGENT_PROTOCOL &&
          model.provider === PRIVATE_AGENT_PROVIDER,
        'PRIVATE_ROOM_RUNTIME_MODEL_CHANGED',
      );
      const selectedOptions: SimpleStreamOptions | undefined = options;
      requireCondition(
        !selectedOptions?.apiKey &&
          !selectedOptions?.fetch &&
          !selectedOptions?.env &&
          !selectedOptions?.headers &&
          !selectedOptions?.onPayload &&
          !selectedOptions?.onResponse &&
          !selectedOptions?.samplingParams &&
          !selectedOptions?.reasoning &&
          !selectedOptions?.deferred &&
          selectedOptions?.temperature === undefined &&
          selectedOptions?.toolChoice === undefined &&
          (selectedOptions?.maxTokens === undefined ||
            selectedOptions.maxTokens === 128),
        'PRIVATE_ROOM_RUNTIME_OVERRIDE_DENIED',
      );
      const tools = getCurrentTools(context.messages);
      requireCondition(
        tools.length === 1 &&
          (await sha256(canonicalJson(tools[0]))) ===
            NATIVE_RESEARCH_FRAMEWORK_TOOL_HASH,
        'PRIVATE_ROOM_RUNTIME_TOOLS_DENIED',
      );
      const system = getCurrentSystemPrompt(context.messages);
      const prefix =
        PRIVATE_AGENT_SYSTEM +
        '\n\n' +
        NATIVE_RESEARCH_EMPTY_ROSTER +
        '\n\nDate: ';
      requireCondition(
        typeof system === 'string' &&
          system.startsWith(prefix) &&
          /^[A-Za-z]{3}, [A-Za-z]{3} [0-9]{1,2}, [0-9]{4}$/.test(
            system.slice(prefix.length),
          ),
        'PRIVATE_ROOM_RUNTIME_PROMPT_CHANGED',
      );
      const messages = context.messages.filter(
        (message) => message.role !== 'system',
      );
      requireCondition(
        messages.length > 0 &&
          messages.at(-1)?.role === 'user' &&
          messages.every((message) =>
            message.role === 'user'
              ? typeof message.content === 'string'
                ? message.content === PRIVATE_AGENT_MESSAGE
                : message.content.length === 1 &&
                  message.content[0]?.type === 'text' &&
                  message.content[0].text === PRIVATE_AGENT_MESSAGE
              : message.role === 'assistant' &&
                message.content.length === 1 &&
                message.content[0]?.type === 'text' &&
                message.content[0].text === PRIVATE_AGENT_STATUS,
          ),
        'PRIVATE_ROOM_RUNTIME_PROMPT_CHANGED',
      );
      const native = authority(),
        instance = execution.flue.eventContext?.id ?? execution.flue.instanceId;
      requireCondition(instance, 'PRIVATE_ROOM_RUNTIME_CONTEXT_REQUIRED');
      const binding = await parsePrivateAgentBinding(
        await native.resolveConversation(instance),
      );
      requireCondition(
        binding.conversation_id === instance && !options?.signal?.aborted,
        'PRIVATE_ROOM_RUNTIME_CONTEXT_CHANGED',
      );
      // The binding deadline bounds execution, as in the native and
      // research providers: an expired binding must not run the
      // retained private work, and work that outlives the deadline
      // must not report success.
      requireCondition(
        Date.now() < binding.deadline_ms,
        'PRIVATE_ROOM_RUNTIME_DEADLINE_EXCEEDED',
      );
      const result = v.parse(
        privateAgentReceiptSchema,
        await native.execute({
          selector: binding.selector,
          binding_ref: binding.binding_ref,
          binding_hash: binding.binding_hash,
        }),
      );
      requireCondition(
        result.binding_hash === binding.binding_hash &&
          !options?.signal?.aborted,
        'PRIVATE_ROOM_RUNTIME_RECEIPT_CHANGED',
      );
      requireCondition(
        Date.now() < binding.deadline_ms,
        'PRIVATE_ROOM_RUNTIME_DEADLINE_EXCEEDED',
      );
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: PRIVATE_AGENT_STATUS }],
        api: PRIVATE_AGENT_PROTOCOL,
        provider: PRIVATE_AGENT_PROVIDER,
        model: PRIVATE_AGENT_MODEL,
        responseId: result.result_ref,
        stopReason: 'stop',
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      output.push({ type: 'start', partial: message });
      output.push({ type: 'text_start', contentIndex: 0, partial: message });
      output.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: PRIVATE_AGENT_STATUS,
        partial: message,
      });
      output.push({
        type: 'text_end',
        contentIndex: 0,
        content: PRIVATE_AGENT_STATUS,
        partial: message,
      });
      output.push({ type: 'done', reason: 'stop', message });
    })().catch(() => {
      const message: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: PRIVATE_AGENT_PROTOCOL,
        provider: PRIVATE_AGENT_PROVIDER,
        model: PRIVATE_AGENT_MODEL,
        stopReason: 'error',
        errorMessage: 'PRIVATE_ROOM_RUNTIME_UNAVAILABLE',
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      output.push({ type: 'error', reason: 'error', error: message });
    });
    return output;
  };
  return createProvider({
    id: PRIVATE_AGENT_PROVIDER,
    auth: {
      apiKey: {
        name: 'Native private authority binding',
        resolve: async () => ({ auth: {} }),
      },
    },
    models: [
      {
        id: PRIVATE_AGENT_MODEL,
        name: PRIVATE_AGENT_MODEL,
        api: PRIVATE_AGENT_PROTOCOL,
        provider: PRIVATE_AGENT_PROVIDER,
        baseUrl: 'https://native.invalid',
        reasoning: false,
        input: ['text'],
        contextWindow: 4096,
        maxTokens: 128,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    api: { stream, streamSimple: stream },
  });
}
