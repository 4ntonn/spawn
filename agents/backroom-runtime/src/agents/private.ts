'use agent';
import * as v from 'valibot';
import { useModel } from '@flue/runtime';
import {
  PRIVATE_AGENT_MODEL,
  PRIVATE_AGENT_PROVIDER,
  PRIVATE_AGENT_SYSTEM,
} from '../private-agent-contract.ts';

export function PrivateNativeAgent() {
  useModel(`${PRIVATE_AGENT_PROVIDER}/${PRIVATE_AGENT_MODEL}`, {
    thinkingLevel: 'off',
    compaction: false,
  });
  return PRIVATE_AGENT_SYSTEM;
}
PrivateNativeAgent.agentName = 'spawn-private-native-v1';
PrivateNativeAgent.initialData = v.strictObject({
  binding_ref: v.string(),
  binding_hash: v.string(),
});
PrivateNativeAgent.durability = { maxAttempts: 3, timeoutMs: 120_000 };
