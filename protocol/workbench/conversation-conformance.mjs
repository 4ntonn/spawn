// Adapter conformance cases for ordinary conversations (issue #136). A host
// adapter supplies storage and access; these cases drive it only through the
// seven generated `spawn_*` conversation tools plus the few host-side controls
// listed below, and check the refusals and recoveries the issue names.
//
// The adapter a case receives:
//   call(who, tool, args)            run a generated tool as a participant
//   targets                          {a, b, b_private, missing} open targets
//   pageSize                         the host's history page bound
//   revoke(who, scope) / grant(who, scope)
//   revokeAfterNextCheck(who, scope) revoke between the entry check and the recheck
//   leave(who, conversation_id)      host-side membership revocation
//   restart()                        close and reopen the same storage
//   close()
// Participants: `a` and `b` are in different projects. `b_private` is a
// private target in b's project. `outsider` is enrolled but takes part in
// nothing. `lookalike` has a's installation id under another project.
// `stranger` is a subject the host never issued.
//
// A passing run is local reference evidence. It does not show that any
// deployed host serves these tools.
const READ = 'conversations:read', WRITE = 'conversations:write';
const DENIED = 'CONVERSATION_NOT_AUTHORIZED';

function must(ok, what) { if (ok !== true) throw Error('CONFORMANCE_FAILED: ' + what); }
/** Deep equality of plain JSON values, whatever their key order. */
const sorted = v => Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
/** The typed refusal code of `fn`, or 'ACCEPTED' when it did not refuse. */
function refusal(fn) {
  try { fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return 'ACCEPTED';
}
function refuses(fn, code, what) { const got = refusal(fn); must(got === code, `${what}: expected ${code}, got ${got}`); }

const proposal = {title: 'Synthetic note', summary: 'One note from the shared transcript', deliverable: 'One paragraph', acceptance_criteria: ['Cites the transcript']};
const invite = h => h.call('a', 'spawn_open_conversation', {idempotency_key: 'a-open', target: h.targets.b}).conversation_id;
/** A invites B and B opens back with a reply: an active thread with one message. */
function negotiated(h) {
  const id = invite(h);
  h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a, message: 'Hello from B'});
  return id;
}
const read = (h, who, id) => h.call(who, 'spawn_read_conversation', {conversation_id: id});
const send = (h, who, id, key, body) => h.call(who, 'spawn_send_message', {conversation_id: id, idempotency_key: key, body});
const agree = (h, who, id, hash) => h.call(who, 'spawn_agree_conversation', {conversation_id: id, transcript_hash: hash});
const draft = (h, who, id, key, hash) => h.call(who, 'spawn_draft_conversation_proposal', {conversation_id: id, idempotency_key: key, transcript_hash: hash, proposal});
const unknownId = 'conv_0000000000000000000000000000000000000000';

export const CONVERSATION_CONFORMANCE_CASES = Object.freeze([
  {
    id: 'two-project-flow',
    covers: 'open, negotiate, read and send between separate participants',
    run(h) {
      const listed = h.call('a', 'spawn_list_conversation_targets', {}).targets;
      must(listed.some(t => same(t.target, h.targets.b)), 'a discovers b as a public target');
      const id = invite(h);
      const invites = h.call('b', 'spawn_list_conversations', {}).conversations;
      must(invites.length === 1 && invites[0].conversation_id === id && invites[0].membership === 'invited', 'b sees one invitation');
      const reply = h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a, message: 'Hello from B'});
      must(reply.conversation_id === id && reply.message.seq === 1, 'b joins the same conversation and its reply is message 1');
      const joined = read(h, 'a', id);
      must(same(joined.messages.map(m => [m.author.project_ref, m.body]), [['project-b', 'Hello from B']]), 'the reply keeps its real author');
      const sent = send(h, 'a', id, 'a-1', 'Hello from A');
      const view = read(h, 'b', id);
      must(view.state === 'active' && view.message_count === 2 && view.transcript_hash === sent.transcript_hash, 'b reads the active conversation');
      // A read returns only the newest page, so a host whose page holds one
      // message shows only the newest of the two.
      must(same(view.messages.map(m => [m.author.project_ref, m.body]), [['project-b', 'Hello from B'], ['project-a', 'Hello from A']].slice(-h.pageSize)), 'messages keep order and their real authors');
      must(agree(h, 'a', id, sent.transcript_hash).agreed === false, 'one agreement is not yet mutual');
      must(agree(h, 'b', id, sent.transcript_hash).agreed === true, 'both members agreed to the same transcript');
      const saved = draft(h, 'a', id, 'd-1', sent.transcript_hash);
      must(saved.state === 'draft' && saved.unconfirmed_counterparty === false, 'the proposal is an unfunded draft');
      must(read(h, 'a', id).message_count === 2, 'agreement and a draft deliver no message');
    },
  },
  {
    id: 'invitation-delivers-nothing',
    covers: 'invitation, agreement and message delivery are distinct transitions',
    run(h) {
      refuses(() => h.call('a', 'spawn_open_conversation', {idempotency_key: 'early', target: h.targets.b, message: 'too early'}), 'CONVERSATION_STATE', 'a message with the invitation');
      must(h.call('b', 'spawn_list_conversations', {}).conversations.length === 0, 'the refused call left no invitation');
      const id = invite(h);
      refuses(() => send(h, 'a', id, 'a-1', 'still too early'), 'CONVERSATION_STATE', 'a message before the invitee joined');
      h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a});
      must(read(h, 'b', id).message_count === 0, 'joining delivers no message');
    },
  },
  {
    id: 'unagreed-access-denied',
    covers: 'unagreed reads and writes',
    run(h) {
      const id = invite(h);
      refuses(() => read(h, 'b', id), DENIED, 'an invitee reads before joining');
      refuses(() => send(h, 'b', id, 'b-1', 'not yet'), DENIED, 'an invitee sends before joining');
      h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a, message: 'Hello from B'});
      const hash = read(h, 'a', id).transcript_hash;
      refuses(() => draft(h, 'a', id, 'd-1', hash), 'CONVERSATION_AGREEMENT_REQUIRED', 'a draft before the writer agreed');
      must(read(h, 'a', id).message_count === 1, 'the refusals wrote nothing');
    },
  },
  {
    id: 'cross-project-denied',
    covers: 'cross-project reads and writes',
    run(h) {
      const id = negotiated(h), hash = read(h, 'a', id).transcript_hash;
      for (const [what, fn] of [
        ['read', () => read(h, 'outsider', id)], ['send', () => send(h, 'outsider', id, 'c-1', 'hello')],
        ['agree', () => agree(h, 'outsider', id, hash)], ['draft', () => draft(h, 'outsider', id, 'c-d', hash)],
      ]) refuses(fn, DENIED, 'another project tries to ' + what);
      refuses(() => read(h, 'a', unknownId), DENIED, 'an unknown conversation fails like a foreign one');
      must(h.call('outsider', 'spawn_list_conversations', {}).conversations.length === 0, 'another project lists nothing');
      must(read(h, 'a', id).message_count === 1 && read(h, 'a', id).transcript_hash === hash, 'the refusals changed nothing');
    },
  },
  {
    id: 'stale-revision',
    covers: 'stale revisions',
    run(h) {
      const id = negotiated(h), old = read(h, 'a', id).transcript_hash;
      agree(h, 'b', id, old);
      const next = send(h, 'a', id, 'a-1', 'A later message').transcript_hash;
      refuses(() => agree(h, 'b', id, old), 'CONVERSATION_STALE_REVISION', 'agreement to an earlier transcript');
      refuses(() => draft(h, 'a', id, 'd-old', old), 'CONVERSATION_STALE_REVISION', 'a draft bound to an earlier transcript');
      refuses(() => draft(h, 'a', id, 'd-new', next), 'CONVERSATION_AGREEMENT_REQUIRED', 'earlier agreement does not cover the later message');
      must(read(h, 'a', id).agreed.length === 0, 'nobody is recorded as agreeing to the current transcript');
    },
  },
  {
    id: 'revoked-membership',
    covers: 'revoked membership',
    run(h) {
      const id = negotiated(h);
      const before = send(h, 'b', id, 'b-1', 'Before leaving');
      h.leave('b', id);
      refuses(() => read(h, 'b', id), DENIED, 'a former member reads');
      refuses(() => send(h, 'b', id, 'b-2', 'After leaving'), DENIED, 'a former member sends');
      refuses(() => send(h, 'b', id, 'b-1', 'Before leaving'), DENIED, 'a former member replays an earlier original');
      refuses(() => h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-again', target: h.targets.a}), 'CONVERSATION_TARGET_UNAVAILABLE', 'a former member reopens the conversation');
      must(h.call('b', 'spawn_list_conversations', {}).conversations.length === 0, 'a former member no longer lists it');
      refuses(() => send(h, 'a', id, 'a-1', 'To nobody'), 'CONVERSATION_STATE', 'a write to the closed conversation');
      const kept = read(h, 'a', id);
      must(kept.state === 'closed' && kept.message_count === 2 && kept.transcript_hash === before.transcript_hash, 'the remaining member keeps the history');
    },
  },
  {
    id: 'revoked-scope',
    covers: 'separate read and write capabilities, kept across a restart',
    run(h) {
      const id = negotiated(h);
      h.revoke('b', WRITE);
      refuses(() => send(h, 'b', id, 'b-1', 'No write scope'), DENIED, 'a send without the write scope');
      must(read(h, 'b', id).message_count === 1, 'the read scope still reads');
      h.restart();
      refuses(() => send(h, 'b', id, 'b-1', 'No write scope'), DENIED, 'a restart does not renew the write scope');
      h.revoke('b', READ);
      refuses(() => read(h, 'b', id), DENIED, 'a read without the read scope');
      refuses(() => h.call('b', 'spawn_list_conversations', {}), DENIED, 'a list without the read scope');
      h.grant('b', READ); h.grant('b', WRITE);
      must(send(h, 'b', id, 'b-1', 'Scope restored').seq === 2, 'a restored scope writes the next message');
    },
  },
  {
    id: 'descriptor-scopes',
    covers: 'the generated read or write scope of each of the seven descriptors',
    run(h) {
      const id = negotiated(h);
      // Both sides have written, and A has agreed to the transcript.
      agree(h, 'a', id, send(h, 'a', id, 'a-1', 'Hello from A').transcript_hash);
      const start = read(h, 'a', id);
      const unchanged = what => {
        const now = read(h, 'a', id);
        must(now.message_count === start.message_count && now.transcript_hash === start.transcript_hash && same(now.agreed, start.agreed) && now.state === start.state, what + ' wrote nothing');
      };
      const invitations = () => h.call('b_private', 'spawn_list_conversations', {}).conversations.length;

      // Read scope only: every write descriptor is refused and writes nothing.
      h.revoke('b', WRITE);
      const writes = [
        ['spawn_open_conversation', () => h.call('b', 'spawn_open_conversation', {idempotency_key: 's-open', target: h.targets.b_private})],
        ['spawn_open_conversation toward an existing conversation', () => h.call('b', 'spawn_open_conversation', {idempotency_key: 's-open-back', target: h.targets.a, message: 'No write scope'})],
        ['spawn_send_message', () => send(h, 'b', id, 's-send', 'No write scope')],
        ['spawn_agree_conversation', () => agree(h, 'b', id, start.transcript_hash)],
        ['spawn_draft_conversation_proposal', () => draft(h, 'b', id, 's-draft', start.transcript_hash)],
      ];
      for (const [tool, fn] of writes) { refuses(fn, DENIED, tool + ' with the read scope only'); unchanged(tool); }
      must(invitations() === 0, 'the refused open left no invitation');
      // The read descriptors still answer.
      must(h.call('b', 'spawn_list_conversation_targets', {}).targets.length > 0, 'spawn_list_conversation_targets answers with the read scope');
      must(h.call('b', 'spawn_list_conversations', {}).conversations.length === 1, 'spawn_list_conversations answers with the read scope');
      must(read(h, 'b', id).message_count === start.message_count, 'spawn_read_conversation answers with the read scope');

      // Write scope only: every read descriptor is refused.
      h.grant('b', WRITE); h.revoke('b', READ);
      refuses(() => h.call('b', 'spawn_list_conversation_targets', {}), DENIED, 'spawn_list_conversation_targets with the write scope only');
      refuses(() => h.call('b', 'spawn_list_conversations', {}), DENIED, 'spawn_list_conversations with the write scope only');
      refuses(() => read(h, 'b', id), DENIED, 'spawn_read_conversation with the write scope only');
      unchanged('the refused reads');
      // The write descriptors answer, each with exactly its own scope.
      must(agree(h, 'b', id, start.transcript_hash).agreed === true, 'spawn_agree_conversation answers with the write scope');
      must(draft(h, 'b', id, 's-draft', start.transcript_hash).state === 'draft', 'spawn_draft_conversation_proposal answers with the write scope');
      must(send(h, 'b', id, 's-send', 'Write scope only').seq === start.message_count + 1, 'spawn_send_message answers with the write scope');
      must(typeof h.call('b', 'spawn_open_conversation', {idempotency_key: 's-open', target: h.targets.b_private}).conversation_id === 'string', 'spawn_open_conversation answers with the write scope');
      must(invitations() === 1, 'the accepted open left one invitation');
    },
  },
  {
    id: 'forged-identity',
    covers: 'forged identities',
    run(h) {
      const id = negotiated(h);
      refuses(() => read(h, 'stranger', id), DENIED, 'a subject the host never issued reads');
      refuses(() => h.call('stranger', 'spawn_list_conversation_targets', {}), DENIED, 'a subject the host never issued lists targets');
      refuses(() => read(h, 'lookalike', id), DENIED, "a's installation id under another project reads");
      refuses(() => send(h, 'lookalike', id, 'l-1', 'as A'), DENIED, "a's installation id under another project sends");
      must(h.call('lookalike', 'spawn_list_conversations', {}).conversations.length === 0, 'the lookalike lists nothing');
      refuses(() => h.call('outsider', 'spawn_send_message', {conversation_id: id, idempotency_key: 'c-1', body: 'as A', author: {project_ref: 'project-a', installation_ref: 'inst-a'}}), 'CONVERSATION_INVALID', 'a request that names its own author');
      must(read(h, 'a', id).message_count === 1, 'the refusals wrote nothing');
    },
  },
  {
    id: 'changed-payload',
    covers: 'changed payloads under an existing original',
    run(h) {
      const id = negotiated(h);
      const first = send(h, 'a', id, 'a-1', 'The original body');
      refuses(() => send(h, 'a', id, 'a-1', 'A changed body'), 'CONVERSATION_ORIGINAL_CONFLICT', 'the same key with another body');
      refuses(() => h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a, message: 'A changed reply'}), 'CONVERSATION_ORIGINAL_CONFLICT', 'the same open key with another message');
      refuses(() => h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a}), 'CONVERSATION_ORIGINAL_CONFLICT', 'the same open key without its message');
      const view = read(h, 'a', id);
      must(view.message_count === 2 && view.transcript_hash === first.transcript_hash && view.messages.at(-1)?.body === 'The original body', 'the original is unchanged');
    },
  },
  {
    id: 'lost-acknowledgement',
    covers: 'recovery of a lost acknowledgement without a duplicate',
    run(h) {
      const id = invite(h);
      // Each write commits, its response is dropped, and the host restarts.
      h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a, message: 'Hello from B'});
      h.restart();
      const reopened = h.call('b', 'spawn_open_conversation', {idempotency_key: 'b-open', target: h.targets.a, message: 'Hello from B'});
      must(reopened.conversation_id === id && reopened.message.seq === 1, 'the open retry returns the original receipt');
      send(h, 'a', id, 'a-1', 'Sent once');
      h.restart();
      const retried = send(h, 'a', id, 'a-1', 'Sent once');
      const view = read(h, 'a', id);
      must(retried.seq === 2 && view.message_count === 2 && view.messages.at(-1)?.message_id === retried.message_id, 'the send retry returns the original receipt');
      must(same(view.messages.map(m => m.body), ['Hello from B', 'Sent once'].slice(-h.pageSize)), 'no message is duplicated');
      agree(h, 'a', id, view.transcript_hash); agree(h, 'b', id, view.transcript_hash);
      const saved = draft(h, 'a', id, 'd-1', view.transcript_hash);
      h.restart();
      must(same(draft(h, 'a', id, 'd-1', view.transcript_hash), saved), 'the draft retry returns the original receipt');
    },
  },
  {
    id: 'history-bounds',
    covers: 'cursor and history bounds',
    run(h) {
      const id = negotiated(h), total = h.pageSize + 2;
      for (let i = 2; i <= total; i++) send(h, i % 2 ? 'a' : 'b', id, 'm-' + i, 'Message ' + i);
      const view = read(h, 'a', id);
      must(view.message_count === total && view.messages.length === h.pageSize && view.earlier_messages === 2, 'a read returns one bounded page and reports the rest');
      must(same(view.messages.map(m => m.seq), Array.from({length: h.pageSize}, (_, i) => i + 3)), 'the page is the newest, in order, with no gap');
      refuses(() => h.call('a', 'spawn_list_conversations', {cursor: 'not a cursor'}), 'CONVERSATION_INVALID', 'a malformed cursor');
      must(same(h.call('a', 'spawn_list_conversations', {cursor: id}), {conversations: [], next_cursor: null}), 'a cursor at the end returns an empty page');
      refuses(() => send(h, 'a', id, 'long', 'x'.repeat(4001)), 'CONVERSATION_INVALID', 'a body over the descriptor bound');
      refuses(() => send(h, 'a', id, '', 'empty key'), 'CONVERSATION_INVALID', 'an empty idempotency key');
      must(read(h, 'a', id).message_count === total, 'the refusals wrote nothing');
    },
  },
  {
    id: 'recheck-after-access',
    covers: 'authorization rechecked after the write',
    run(h) {
      const id = negotiated(h);
      h.revokeAfterNextCheck('b', WRITE);
      refuses(() => send(h, 'b', id, 'b-1', 'Revoked mid-write'), DENIED, 'a write whose grant is revoked before the recheck');
      must(read(h, 'a', id).message_count === 1, 'the interrupted write rolled back');
      refuses(() => send(h, 'b', id, 'b-1', 'Revoked mid-write'), DENIED, 'the revocation is kept after the call');
      h.grant('b', WRITE);
      const sent = send(h, 'b', id, 'b-1', 'Revoked mid-write');
      must(sent.seq === 2 && read(h, 'a', id).message_count === 2, 'the rolled-back original left no receipt behind');
    },
  },
  {
    id: 'revocation-waits-for-its-scope',
    covers: 'a pending revocation fires only on a check of its own scope',
    run(h) {
      const id = negotiated(h);
      h.revokeAfterNextCheck('b', WRITE);
      // A read-only call answers yes for READ, not WRITE: it must not
      // consume the pending WRITE revocation, and it must not lose the grant.
      must(h.call('b', 'spawn_list_conversations', {}).conversations.length === 1, 'a read-only call still lists the conversation');
      must(read(h, 'b', id).message_count === 1, 'a read still succeeds while the WRITE revocation waits');
      // The grant is intact again, so the next write is the one the pending
      // revocation lands on: entry check passes, recheck fails, write rolls back.
      h.grant('b', WRITE);
      refuses(() => send(h, 'b', id, 'b-1', 'Revoked mid-write'), DENIED, 'the pending WRITE revocation still fires on the next write after read-only calls');
      must(read(h, 'a', id).message_count === 1, 'the interrupted write rolled back');
      refuses(() => send(h, 'b', id, 'b-1', 'Revoked mid-write'), DENIED, 'the revocation is kept after the call');
    },
  },
  {
    id: 'discovery-hides-private',
    covers: 'discovery exposes no hidden target or private history',
    run(h) {
      for (const who of ['a', 'b', 'outsider']) {
        const listed = h.call(who, 'spawn_list_conversation_targets', {}).targets;
        must(!listed.some(t => same(t.target, h.targets.b_private)), who + ' does not list the private target');
        must(listed.every(t => same(Object.keys(t).sort(), ['label', 'target'])), 'a listed target carries only its address and label');
      }
      const hidden = refusal(() => h.call('a', 'spawn_open_conversation', {idempotency_key: 'p-1', target: h.targets.b_private}));
      const missing = refusal(() => h.call('a', 'spawn_open_conversation', {idempotency_key: 'p-2', target: h.targets.missing}));
      must(hidden === 'CONVERSATION_TARGET_UNAVAILABLE' && hidden === missing, 'a private target fails exactly like a missing one');
      must(typeof h.call('b', 'spawn_open_conversation', {idempotency_key: 'p-3', target: h.targets.b_private}).conversation_id === 'string', 'the same project reaches its private target');
      const id = negotiated(h);
      send(h, 'a', id, 'a-1', 'Private to a and b');
      must(h.call('outsider', 'spawn_list_conversations', {}).conversations.length === 0, 'another project lists no conversation');
      const pending = h.call('b_private', 'spawn_list_conversations', {}).conversations;
      must(pending.length === 1 && pending[0].membership === 'invited' && !('transcript_hash' in pending[0]) && !('messages' in pending[0]), 'an invitee sees the invitation without the transcript');
    },
  },
]);

/**
 * Run every case, each on a new adapter from `open()`.
 * @param open returns a fresh adapter on new, empty storage.
 * @returns one `{id, covers, ok, detail}` per case; `detail` is null on a pass.
 */
export function runConversationConformance(open) {
  if (typeof open !== 'function') throw Error('CONFORMANCE_ADAPTER_REQUIRED');
  return CONVERSATION_CONFORMANCE_CASES.map(({id, covers, run}) => {
    let adapter, detail = null;
    try { adapter = open(); run(adapter); } catch (error) { detail = error instanceof Error ? error.message : String(error); }
    try { adapter?.close(); } catch (error) { detail ??= error instanceof Error ? error.message : String(error); }
    return {id, covers, ok: detail === null, detail};
  });
}
