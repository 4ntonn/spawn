import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyRecipientCommand,
  initialRecipientState,
  type RecipientScope,
  type RecipientState,
} from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';
import {
  buildAcceptedPreferencePin,
  type RetrievedWorkPreference,
} from '../src/backroom-privacy/knowledge-run-preference.ts';

const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

async function acceptedFixture(text: string): Promise<{
  scope: RecipientScope;
  state: RecipientState;
  view: RetrievedWorkPreference;
}> {
  const scope: RecipientScope = {
    ownerId: 'recipient',
    projectId: 'project',
    childId: 'local-child',
  };
  const view: RetrievedWorkPreference = {
    selectionId: 'sel',
    operationId: 'op',
    releaseId: 'release',
    mediaType: 'text/plain',
    purpose: 'retrieve',
    text,
    source: { ownerId: 'donor', projectId: 'donor-project', roomId: hash('room') },
    recipient: { ownerId: scope.ownerId, projectId: scope.projectId, audienceId: 'team' },
    manifestSha256: hash('manifest'),
    revisionBindingDigest: hash('signed blinded revision'),
    objectSha256: hash(text),
  };
  const source = {
    releaseDigest: view.manifestSha256,
    revisionDigest: view.revisionBindingDigest,
  };
  let state = initialRecipientState(view.objectSha256, [source]);
  const port = {
    async transact(_authorizedScope: RecipientScope, _command: unknown, _key: string, _fp: string, apply: (s: RecipientState) => { next: RecipientState; reply: unknown }) {
      const applied = apply(state);
      state = applied.next;
      return applied.reply;
    },
  };
  await applyRecipientCommand(port as never, scope, {
    kind: 'review',
    id: 'critic',
    review: {
      candidate: view.objectSha256,
      predecessor: null,
      epoch: 0,
      sources: [source],
      reviewReceipt: hash('review'),
      verdict: 'supports',
    },
  });
  await applyRecipientCommand(port as never, scope, {
    kind: 'accept',
    id: 'accept',
    candidate: view.objectSha256,
    predecessor: null,
    epoch: 0,
    reviewReceipt: hash('review'),
    revision: hash('local revision'),
    acceptanceReceipt: hash('accept'),
    authorityReceipt: hash('authority'),
  });
  return { scope, state, view };
}

describe('buildAcceptedPreferencePin preference text', () => {
  it('still builds a pin for dispatchable preference text', async () => {
    const { scope, state, view } = await acceptedFixture('Number each handoff item.');
    expect(buildAcceptedPreferencePin(scope, state, view).objectSha256).toBe(view.objectSha256);
  });

  it('builds a pin at the smallest dispatch envelope limit', async () => {
    const { scope, state, view } = await acceptedFixture('x'.repeat(32679));
    expect(buildAcceptedPreferencePin(scope, state, view).objectSha256).toBe(view.objectSha256);
  });

  it.each([
    ['blank-rendering', ' \u200b\u0301'],
    ['lone surrogate', '\ud800x'],
    ['one character past the smallest dispatch envelope', 'x'.repeat(32680)],
    ['oversize', 'x'.repeat(40000)],
  ])('refuses %s preference text the runtime can never dispatch', async (_label, text) => {
    const { scope, state, view } = await acceptedFixture(text);
    expect(() => buildAcceptedPreferencePin(scope, state, view)).toThrowError(
      'WORK_PREFERENCE_NOT_ACCEPTED',
    );
  });
});
