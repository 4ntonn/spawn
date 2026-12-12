import { isCliEntry } from './cli-entry.mjs';
import { hash, planCommission } from './plan.mjs';

export function fixture() {
  const now = Date.UTC(2026, 11, 2, 12);
  const card = {
    schema_version: 'room_service.v1',
    service_id: 'fixture.research.citations',
    version: 1,
    room_id: 'fixture.research',
    name: 'Cited research',
    description: 'Produce a short briefing from supplied material.',
    contact_public_agent_id: 'fixture.researcher',
    offer_id: 'fixture.research.offer',
    offer_version: 1,
    agent_version: 1,
    capability: 'research.cited_findings',
    input_schema: 'brief_v1',
    output_schemas: ['markdown_v1'],
    max_request_bytes: 4096,
    max_run_micro_usd: '500000',
    cancellation_terms_hash: hash('Fixture cancellation terms v1'),
    availability: 'available',
    unavailable_reason: null,
  };
  const order = {
    schema_version: 'work_order.v1',
    order_id: 'fixture.commission.001',
    root_objective_id: 'fixture.creator.briefing',
    parent_order_id: null,
    requester_room_id: 'fixture.creator',
    submitting_role_id: 'fixture.editor',
    recipient_service_id: card.service_id,
    service_card_hash: hash(card),
    capability: card.capability,
    brief: 'Summarize this synthetic workshop in two bullets. [Intake] 18 proposals were received. [Review] 12 proposals reached review.',
    inputs: [],
    deliverables: [{ name: 'brief', schema: 'markdown_v1', required: true }],
    acceptance_tests: [
      'The Markdown brief contains two bullets, one for each supplied count.',
      'Each bullet reproduces its source count and cites [Intake] or [Review] as appropriate.',
    ],
    allowed_tools: [],
    model_route_ids: ['fixture.openrouter.route'],
    allowed_child_service_ids: [],
    dependency_plan_hash: hash([]),
    execution_policy_hash: hash('Fixture text-only research policy v1'),
    limits: {
      max_micro_usd: '400000', max_turns: 2, max_tool_calls: 0, max_depth: 0,
      max_revisions: 1, max_output_bytes: 4096, max_input_tokens: 1024,
      max_output_tokens: 256, max_media_duration_ms: 0, max_storage_bytes: 4096,
      max_concurrent_effects: 1,
    },
    payer: 'recipient',
    reservation_scope: 'order_lifetime',
    settlement_rule: 'verified_usage',
    payer_policy_hash: hash('Fixture recipient compute budget v1'),
    export_policy_hash: hash('Fixture selected output only v1'),
    retention_policy_hash: hash('Fixture retention v1'),
    cancellation_terms_hash: card.cancellation_terms_hash,
    permitted_subprocessor_ids: [],
    partial_delivery_allowed: false,
    independent_review_required: true,
    deadline_at: now + 24 * 3_600_000,
  };
  // Sample public keys generated for this example. No private keys are included.
  const commercial = {
    payer: '7A8HnwmHkoZEKk6oyhgWL2jV2SYaCULDVdZh2pEu3gU5',
    payee: '7daDb4YfFuXyZLL5rMDzDD9nG4qhwAw4uBV7U7TzmGaf',
    arbiter: '5mBAEP5bbX7xzbea17EohRUkq7f8Sw7caXwwpHLT46vZ',
    amount: '25',
    expiryHours: 72,
  };
  return { now, card, order, commercial };
}

if (isCliEntry(import.meta)) console.log(JSON.stringify(planCommission(fixture()), null, 2));
