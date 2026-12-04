import * as v from 'valibot';
import type { NativeResearchAuthority, NativeResearchSelector } from './native-research-contract.ts';
import type { RuntimeConversation } from './bridge.ts';
import { canonicalJson, requireCondition } from './contracts.ts';
import { parseResearchBinding, researchAdmissionSchema, researchSelectorSchema } from './research-contracts.ts';

export class NativeResearchBridge {
  private native: NativeResearchAuthority;
  private conversation: (id: string) => RuntimeConversation;
  constructor(native: NativeResearchAuthority, conversation: (id: string) => RuntimeConversation) {
    requireCondition(
      native !== null && typeof native === 'object' && !Array.isArray(native) &&
      typeof native.resolve === 'function' && typeof native.prepare === 'function' &&
      typeof native.admitted === 'function' && typeof native.admission === 'function' &&
      typeof native.stop === 'function',
      'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE',
    );
    requireCondition(typeof conversation === 'function', 'NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE');
    this.native = native;
    this.conversation = conversation;
  }
  private openConversation(id: string): RuntimeConversation {
    const conv = this.conversation(id);
    requireCondition(
      conv !== null && typeof conv === 'object' &&
      typeof conv.dispatch === 'function' && typeof conv.read === 'function' && typeof conv.abort === 'function',
      'NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE',
    );
    return conv;
  }
  private async resolveBinding(selector: NativeResearchSelector, operation: 'dispatch' | 'read' | 'abort') {
    const requestedJson = canonicalJson(selector);
    const parsed = v.safeParse(researchSelectorSchema, JSON.parse(requestedJson));
    requireCondition(parsed.success, 'NATIVE_RESEARCH_SELECTOR_INVALID');
    const requested = parsed.output;
    const binding = await parseResearchBinding(await this.native.resolve({ ...requested }, operation), {
      allowLegacyDateLabel: operation !== 'dispatch',
    });
    requireCondition(canonicalJson(binding.selector) === canonicalJson(requested), 'NATIVE_RESEARCH_SCOPE_MISMATCH');
    return binding;
  }
  async send(selector: NativeResearchSelector) {
    const binding = await this.resolveBinding(selector, 'dispatch');
    const intent = { selector: { ...binding.selector }, binding_ref: binding.binding_ref,
      binding_hash: binding.binding_hash, conversation_id: binding.conversation_id,
      delivery_key: binding.delivery_key };
    const conversation = this.openConversation(binding.conversation_id);
    await this.native.prepare(intent);
    const receipt = v.parse(researchAdmissionSchema, await conversation.dispatch({
      message: binding.message, initialData: { binding_ref: binding.binding_ref,
        binding_hash: binding.binding_hash, system_instructions: binding.system_instructions },
      idempotencyKey: binding.delivery_key,
    }));
    await this.native.admitted(intent, receipt);
    return receipt;
  }
  async read(selector: NativeResearchSelector) {
    const binding = await this.resolveBinding(selector, 'read');
    // The authority answers null for a run it never admitted.
    const admission = await this.native.admission({ ...binding.selector });
    requireCondition(admission !== null && admission !== undefined, 'NATIVE_RESEARCH_ADMISSION_NOT_RECORDED');
    const receipt = v.parse(researchAdmissionSchema, admission);
    return this.openConversation(binding.conversation_id).read(receipt.submissionId);
  }
  async abort(selector: NativeResearchSelector) {
    const binding = await this.resolveBinding(selector, 'abort');
    const conversation = this.openConversation(binding.conversation_id);
    await this.native.stop({ ...binding.selector });
    await conversation.abort();
  }
}
