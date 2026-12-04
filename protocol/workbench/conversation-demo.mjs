// Two-project conversation example (issue #136). Two synthetic participants
// in different projects open, negotiate, read and send through the generated
// `spawn_*` conversation tools on one real SQLite file, with a restart in the
// middle. Then every adapter conformance case runs against the same fixture
// host. Local and synthetic only: no network, credential, model or funding.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../spawn-backend/src/core/offline-conversation.mjs';
import { openConversationHost, PARTICIPANTS } from './conversation-host.mjs';
import { runConversationConformance } from './conversation-conformance.mjs';

const args = process.argv.slice(2);
if (args.some(a => a !== '--keep')) throw Error('Usage: node --experimental-sqlite protocol/workbench/conversation-demo.mjs [--keep]');
const keep = args.includes('--keep');
const dir = mkdtempSync(join(tmpdir(), 'spawn-conversation-demo-'));
const code = fn => { try { fn(); } catch (error) { return error?.message ?? String(error); } return 'ACCEPTED'; };
let report;
try {
  const host = openConversationHost(join(dir, 'host.sqlite'));
  try {
    const steps = [], step = (transition, who, result) => steps.push({transition, by: who, ...result});
    const served = host.tools.list();

    // Discovery, then the invitation. An invitation delivers no message.
    const targets = host.call('a', 'spawn_list_conversation_targets', {}).targets;
    const opened = host.call('a', 'spawn_open_conversation', {idempotency_key: 'demo-a-open', target: host.targets.b});
    const id = opened.conversation_id;
    step('invitation', 'a', {conversation_id: id, terms_sha256: opened.terms_sha256, message: opened.message});
    const invited = host.call('b', 'spawn_list_conversations', {}).conversations[0];

    // Participation agreement: B opens back under the same terms, with a reply.
    const joined = host.call('b', 'spawn_open_conversation', {idempotency_key: 'demo-b-open', target: host.targets.a, message: 'Hello from project B.'});
    step('participation_agreement', 'b', {conversation_id: joined.conversation_id, message_seq: joined.message.seq});

    // Ordinary message. The acknowledgement is dropped, the host restarts,
    // and the retry returns the original receipt without a second message.
    const body = 'Can you check the selected evidence?';
    host.call('a', 'spawn_send_message', {conversation_id: id, idempotency_key: 'demo-a-1', body});
    host.restart();
    const sent = host.call('a', 'spawn_send_message', {conversation_id: id, idempotency_key: 'demo-a-1', body});
    step('message', 'a', {message_seq: sent.seq, recovered_after_restart: true});
    const changed = code(() => host.call('a', 'spawn_send_message', {conversation_id: id, idempotency_key: 'demo-a-1', body: 'A changed body.'}));

    // Transcript agreement by both members, then an unfunded draft.
    const view = host.call('b', 'spawn_read_conversation', {conversation_id: id});
    const early = code(() => host.negotiation.request({conversation_id: id, idempotency_key: 'demo-early', transcript_hash: view.transcript_hash, scope: {title: 'Evidence check', deliverable: 'One paragraph', acceptance_criteria: ['Names the evidence']}}, host.subject('a')));
    for (const who of ['a', 'b']) step('transcript_agreement', who, {agreed_by_all: host.call(who, 'spawn_agree_conversation', {conversation_id: id, transcript_hash: view.transcript_hash}).agreed});
    const draft = host.call('a', 'spawn_draft_conversation_proposal', {conversation_id: id, idempotency_key: 'demo-draft', transcript_hash: view.transcript_hash, proposal: {title: 'Evidence check', summary: 'Check the selected evidence from this conversation.', deliverable: 'One paragraph', acceptance_criteria: ['Names the evidence']}});
    step('unfunded_draft', 'a', {draft_id: draft.draft_id, state: draft.state});

    // Scoped request and accepted result: state-machine transitions that the
    // generated tools do not expose. Neither funds or runs anything.
    const request = host.negotiation.request({conversation_id: id, idempotency_key: 'demo-request', transcript_hash: view.transcript_hash, scope: {title: 'Evidence check', deliverable: 'One paragraph', acceptance_criteria: ['Names the evidence']}}, host.subject('a'));
    step('scoped_request', 'a', {request_id: request.request_id, agreed_transcript: request.agreed_transcript});
    const submitted = host.negotiation.submitResult(request.request_id, 'The selected evidence is retained.', host.subject('b'));
    step('submitted_result', 'b', {state: submitted.state, result_sha256: submitted.result_sha256});
    const accepted = host.negotiation.acceptResult(request.request_id, submitted.result_sha256, host.subject('a'));
    step('accepted_result', 'a', {state: accepted.state});

    const final = host.call('a', 'spawn_read_conversation', {conversation_id: id});
    const refusals = {
      outsider_reads: code(() => host.call('outsider', 'spawn_read_conversation', {conversation_id: id})),
      lookalike_reads: code(() => host.call('lookalike', 'spawn_read_conversation', {conversation_id: id})),
      unissued_subject_reads: code(() => host.call('stranger', 'spawn_read_conversation', {conversation_id: id})),
      changed_body_under_same_key: changed,
      request_before_agreement: early,
      private_target_from_another_project: code(() => host.call('a', 'spawn_open_conversation', {idempotency_key: 'demo-private', target: host.targets.b_private})),
      missing_target: code(() => host.call('a', 'spawn_open_conversation', {idempotency_key: 'demo-missing', target: host.targets.missing})),
    };
    const functional = {
      contract_sha256: served.contract_sha256, implementation: served.implementation, tools: served.tools.map(t => t.name),
      participants: {a: PARTICIPANTS.a, b: PARTICIPANTS.b},
      public_targets: targets.map(t => t.target),
      invitation_as_seen_by_b: {membership: invited.membership, transcript_visible: 'transcript_hash' in invited},
      steps,
      history: {state: final.state, message_count: final.message_count, transcript_hash: final.transcript_hash, messages: final.messages.map(m => ({seq: m.seq, project: m.author.project_ref, body: m.body}))},
      refusals,
      outsider_conversations: host.call('outsider', 'spawn_list_conversations', {}).conversations.length,
    };
    report = {profile: 'local-synthetic-only', ...functional};
  } finally { host.close(); }

  // Adapter conformance: every case on its own new store.
  let n = 0;
  const cases = runConversationConformance(() => openConversationHost(join(mkdtempSync(join(dir, 'case-' + n++ + '-')), 'host.sqlite'), {pageSize: 4}));
  report.conformance = {passed: cases.filter(c => c.ok).length, total: cases.length, cases: cases.map(({id, ok, detail}) => ({id, ok, detail}))};
  report.functional_sha256 = hash(JSON.stringify(report));
  report.retainedDirectory = keep ? dir : null;
  console.log(JSON.stringify(report, null, 2));
  if (report.conformance.passed !== report.conformance.total) process.exitCode = 1;
} finally {
  if (!keep) rmSync(dir, {recursive: true, force: true});
}
