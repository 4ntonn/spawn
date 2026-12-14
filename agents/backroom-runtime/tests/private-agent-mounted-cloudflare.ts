import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { canonicalJson, requireCondition, sha256 } from '../src/contracts.ts';
import {
  PRIVATE_AGENT_PROTOCOL,
  PRIVATE_AGENT_OWNER,
  privateAgentConversation,
  privateAgentConversationSelector,
  type PrivateAgentAuthority,
  type PrivateAgentSelector,
  type PrivateAgentTicket,
  type PrivateAgentBinding,
  type PrivateAgentReceipt,
  type PrivateAgentAdmission,
} from '../src/private-agent-contract.ts';
export { PrivateNativeRuntime } from '../src/cloudflare.ts';

interface State {
  binding: PrivateAgentBinding;
  admission: PrivateAgentAdmission | null;
  receipt: PrivateAgentReceipt | null;
  scenario: string;
  executions: number;
  effects: number;
  lost: boolean;
}
export class PrivateAgentFixtureRecords extends DurableObject {
  async invoke(
    action: string,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    let state = await this.ctx.storage.get<State>('state');
    if (action === 'configure') {
      const selector = input.selector as PrivateAgentSelector;
      const payload = {
        version: PRIVATE_AGENT_PROTOCOL,
        runtime_owner: PRIVATE_AGENT_OWNER,
        selector,
        owner_hash: await sha256('synthetic-native-owner-' + selector.run_id),
        binding_ref: 'binding_' + selector.run_id,
        conversation_id: privateAgentConversation(selector),
        delivery_key: 'delivery_' + selector.run_id,
        deadline_ms: Date.now() + 120000,
      };
      state = {
        binding: {
          ...payload,
          binding_hash: await sha256(canonicalJson(payload)),
        },
        admission: null,
        receipt: null,
        scenario: String(input.scenario),
        executions: 0,
        effects: 0,
        lost: false,
      };
      await this.ctx.storage.put('state', state);
      return selector;
    }
    requireCondition(state, 'PRIVATE_ROOM_FIXTURE_MISSING');
    if (action === 'snapshot') return state;
    const selector = (input.selector ??
      (input.ticket as PrivateAgentTicket)?.selector) as PrivateAgentSelector;
    requireCondition(
      canonicalJson(selector) === canonicalJson(state.binding.selector),
      'PRIVATE_ROOM_RUNTIME_SCOPE_CHANGED',
    );
    if (action === 'resolve') return state.binding;
    if (action === 'admission') return state.admission;
    if (action === 'stop') return null;
    const ticket = input.ticket as PrivateAgentTicket;
    requireCondition(
      ticket.binding_hash === state.binding.binding_hash &&
        ticket.binding_ref === state.binding.binding_ref,
      'PRIVATE_ROOM_RUNTIME_BINDING_CHANGED',
    );
    if (action === 'admitted') {
      const receipt = input.receipt as PrivateAgentAdmission;
      requireCondition(
        !state.admission ||
          state.admission.submissionId === receipt.submissionId,
        'PRIVATE_ROOM_RUNTIME_ADMISSION_CHANGED',
      );
      state.admission ??= receipt;
      const lost = state.scenario === 'lost_ack' && !state.lost;
      state.lost ||= lost;
      await this.ctx.storage.put('state', state);
      if (lost) throw new Error('PRIVATE_ROOM_SYNTHETIC_ACK_LOST');
      return null;
    }
    requireCondition(action === 'execute', 'PRIVATE_ROOM_FIXTURE_ACTION');
    state.executions++;
    if (!state.receipt) {
      state.effects++;
      state.receipt = {
        version: PRIVATE_AGENT_PROTOCOL,
        binding_hash: state.binding.binding_hash,
        state: 'succeeded',
        result_ref: await sha256('native-result-' + selector.run_id),
      };
    }
    await this.ctx.storage.put('state', state);
    if (state.scenario === 'native_error')
      throw new Error('PRIVATE_NATIVE_ERROR_SENTINEL_8491');
    if (state.scenario === 'extra_output')
      return {
        ...state.receipt,
        output: 'PRIVATE_NATIVE_OUTPUT_SENTINEL_5728',
      };
    return state.receipt;
  }
}
export class PrivateAgentFixtureAuthority
  extends WorkerEntrypoint<{
    NATIVE_RECORDS: DurableObjectNamespace<PrivateAgentFixtureRecords>;
  }>
  implements PrivateAgentAuthority
{
  private invoke<T>(
    action: string,
    selector: PrivateAgentSelector,
    values: Record<string, unknown> = {},
  ): Promise<T> {
    return this.env.NATIVE_RECORDS.get(
      this.env.NATIVE_RECORDS.idFromName(selector.run_id),
    ).invoke(action, { selector, ...values }) as Promise<T>;
  }
  configure(selector: PrivateAgentSelector, scenario: string) {
    return this.invoke<PrivateAgentSelector>('configure', selector, {
      scenario,
    });
  }
  snapshot(selector: PrivateAgentSelector) {
    return this.invoke<State>('snapshot', selector);
  }
  resolve(selector: PrivateAgentSelector) {
    return this.invoke<PrivateAgentBinding>('resolve', selector);
  }
  resolveConversation(value: string) {
    return this.resolve(privateAgentConversationSelector(value));
  }
  admitted(ticket: PrivateAgentTicket, receipt: PrivateAgentAdmission) {
    return this.invoke<void>('admitted', ticket.selector, { ticket, receipt });
  }
  admission(selector: PrivateAgentSelector) {
    return this.invoke<PrivateAgentAdmission | null>('admission', selector);
  }
  execute(ticket: PrivateAgentTicket) {
    return this.invoke<PrivateAgentReceipt>('execute', ticket.selector, {
      ticket,
    });
  }
  stop(selector: PrivateAgentSelector) {
    return this.invoke<void>('stop', selector);
  }
}
