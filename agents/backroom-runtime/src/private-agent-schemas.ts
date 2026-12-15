import * as v from 'valibot';
import { canonicalJson, requireCondition, sha256 } from './contracts.ts';
import {
  PRIVATE_AGENT_OWNER,
  PRIVATE_AGENT_PROTOCOL,
  privateAgentConversation,
} from './private-agent-contract.ts';

const identifier = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/),
);
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
export const privateAgentSelectorSchema = v.strictObject({
  owner_id: identifier,
  project_id: identifier,
  room_id: identifier,
  run_id: identifier,
  run_epoch: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
});
const bindingSchema = v.strictObject({
  version: v.literal(PRIVATE_AGENT_PROTOCOL),
  runtime_owner: v.literal(PRIVATE_AGENT_OWNER),
  selector: privateAgentSelectorSchema,
  owner_hash: digest,
  binding_ref: identifier,
  binding_hash: digest,
  conversation_id: v.string(),
  delivery_key: identifier,
  deadline_ms: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
});
export const privateAgentAdmissionSchema = v.strictObject({
  submissionId: v.string(),
  acceptedAt: v.string(),
  uid: v.string(),
  deduplicated: v.optional(v.boolean()),
});
export const privateAgentReceiptSchema = v.strictObject({
  version: v.literal(PRIVATE_AGENT_PROTOCOL),
  binding_hash: digest,
  state: v.picklist(['succeeded', 'needs_attention', 'pending', 'cancelled']),
  result_ref: digest,
});
export async function parsePrivateAgentBinding(value: unknown) {
  const binding = v.parse(bindingSchema, value),
    { binding_hash, ...payload } = binding;
  requireCondition(
    binding.conversation_id === privateAgentConversation(binding.selector) &&
      binding_hash === (await sha256(canonicalJson(payload))),
    'PRIVATE_ROOM_RUNTIME_BINDING_CHANGED',
  );
  return binding;
}
