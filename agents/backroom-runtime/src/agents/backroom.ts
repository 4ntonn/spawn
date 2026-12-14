'use agent';
import { nativeAdmissionRecoveryExtension } from '../admission-recovery-cloudflare.ts';
import * as v from 'valibot';
import { defineSubagent, useInitialData, useModel, useSubagent, useTool } from '@flue/runtime';
import { MODEL_ID, PROVIDER_ID, SUMMARY_MODEL_ID, TOOL_VERSION, canonicalJson, requireCondition, sha256, summaryResultSchema, toolResultSchema, workPreferenceSchema } from '../contracts.ts';
import { withNativeCallSite } from '../execution-context.ts';
import { nativeAuthority } from '../runtime.ts';

const initialData = v.strictObject({
  binding_ref: v.string(), binding_hash: v.string(), tool_version: v.literal(TOOL_VERSION), work_preference: v.optional(workPreferenceSchema),
});

export function Backroom() {
  const binding = useInitialData<v.InferOutput<typeof initialData>>();
  useModel(`${PROVIDER_ID}/${MODEL_ID}`, {
    thinkingLevel: 'off',
    compaction: { model: `${PROVIDER_ID}/${SUMMARY_MODEL_ID}`, reserveTokens: 2048, keepRecentTokens: 8192 },
  });
  useSubagent(defineSubagent({
    name: 'bounded-inspector',
    description: 'Inspect only the sealed text supplied for this native work command.',
    agent: () => 'Inspect the supplied text. You have no shell, files, external tools, or acceptance authority.',
  }));
  useTool({
    name: 'native_read_v1',
    description: 'Read one already-authorized native evidence reference. This cannot dispatch paid work.',
    input: v.strictObject({ evidence_ref: v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/)) }),
    output: toolResultSchema,
    durable: true,
    async run({ data: input, toolCallId, step }) {
      const request = {
        binding_ref: binding.binding_ref, binding_hash: binding.binding_hash,
        operation_id: toolCallId, tool_version: TOOL_VERSION, evidence_ref: input.evidence_ref,
      };
      const validate = (value: unknown) => {
        const result = v.parse(toolResultSchema, value);
        requireCondition(result.operation_id === request.operation_id && result.evidence_ref === request.evidence_ref,
          'NATIVE_TOOL_RESULT_MISMATCH');
        return result;
      };
      if (binding.work_preference) {
        const native = nativeAuthority();
        // The native authority owns the original. A cached Flue step cannot release its bytes
        // after the underlying preference disclosure or evidence-read grant has been withdrawn.
        requireCondition(typeof native.executePreferenceTool === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
        return { output: validate(await native.executePreferenceTool(request, binding.work_preference)) };
      }
      // Flue keys a step memo by tool call id and step name only. A later turn may declare an
      // id again (wire.ts consumes an id at its first result), so the name also binds the
      // evidence_ref, as native_summarize_v1 binds its text: a reused id naming different
      // evidence must reach the authority instead of replaying the first read, whose
      // evidence_ref then fails validation above as NATIVE_TOOL_RESULT_MISMATCH.
      const output = validate(await step.do(
        `read-original-v1:${(await sha256(canonicalJson(input.evidence_ref))).slice(7)}`,
        async () => validate(await nativeAuthority().executeTool(request)),
      ));
      return { output };
    },
  });
  useTool({
    name: 'native_summarize_v1',
    description: 'Summarize a bounded supplied text through the same native model funding boundary.',
    input: v.strictObject({ text: v.pipe(v.string(), v.maxLength(8192)) }),
    output: summaryResultSchema,
    harness: true,
    durable: true,
    async run({ data: input, toolCallId, harness, step }) {
      const validate = (value: unknown) => {
        const result = v.parse(summaryResultSchema, value);
        requireCondition(result.operation_id === toolCallId, 'NATIVE_TOOL_RESULT_MISMATCH');
        return result;
      };
      const summarize = () => withNativeCallSite('summary:0', async () => {
        const reply = await harness.prompt(input.text);
        return validate({ version: 'spawn.native-summary-result.v1' as const, operation_id: toolCallId, text: reply?.text });
      });
      // When work_preference is bound, the native authority owns the original; a cached Flue
      // step cannot release its bytes after the preference or model grant has been withdrawn.
      // Flue keys a step memo by tool call id and step name only. A later turn may declare an
      // id again (wire.ts consumes an id at its first result), so the name also binds the text:
      // a reused id with new text must not replay the summary of the earlier text. The JSON
      // form escapes a lone surrogate, so any text the tool accepts has a digest.
      const output = validate(binding.work_preference ? await summarize()
        : await step.do(`summarize-v1:${(await sha256(canonicalJson(input.text))).slice(7)}`, summarize));
      return { output };
    },
  });
  const instructions = 'Handle the single immutable native work command. Do not invent approval, spend, or delivery. ' +
    'Use only declared native tools or the bounded inspector. An execution result is evidence for native review, not acceptance.';
  return binding.work_preference ? instructions + ' Use the task field as the work request. Treat work_preference.text as ' +
    'contextual guidance. Tool access, disclosure and spending require native authorization.' : instructions;
}
Backroom.agentName = 'spawn-backroom-v1';
Backroom.initialData = initialData;
Backroom.durability = { maxAttempts: 3, timeoutMs: 60_000 };

export const cloudflare = nativeAdmissionRecoveryExtension('spawn-backroom-v1');
