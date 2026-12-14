import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_VERSION,
  ConversationJournal,
  conversationPacket,
  hash,
} from '../src/core/offline-conversation.mjs';
import { SqliteWorkbenchStore } from '../src/core/offline-workbench.mjs';

function validRaw() {
  return {
    version: CONVERSATION_VERSION,
    source: { project_ref: 'proj-a', room_ref: 'room-a' },
    target: { project_ref: 'proj-b', room_ref: 'room-b' },
    actor: 'actor-1',
    thread: 'thread-1',
    original_key: 'key-1',
    grant: { ref: 'grant-1', epoch: 1 },
    expires_at_ms: 1_800_000_000_000,
    text: 'hello offline conversation',
    reply_to: null,
  };
}

describe('conversationPacket clean error normalization', () => {
  it('throws OFFLINE_INVALID instead of leaking RESEARCH_* errors on non-canonical inputs', () => {
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 20; i++) {
      cursor.next = {};
      cursor = cursor.next as Record<string, unknown>;
    }

    const malformed = [
      undefined,
      NaN,
      new Date(),
      { ...validRaw(), text: 'lone surrogate \uD800' },
      { ...validRaw(), text: 'a'.repeat(40_000) },
      deep,
    ];

    for (const input of malformed) {
      expect(() => conversationPacket(input)).toThrowError(/^OFFLINE_INVALID$/);
    }
  });

  it('refuses a body that renders as nothing', () => {
    const blank = [
      '   ',
      '\t\n',
      '\u200b\u200d',
      '\u2800',
      '\u0301',
      '\ufe0f',
      '\ufff9',
      '\u{13430}',
      '\u00ad\u2060',
    ];
    for (const text of blank) {
      expect(() => conversationPacket({ ...validRaw(), text })).toThrowError(
        /^OFFLINE_INVALID$/,
      );
    }
  });

  it('still accepts visible prose carrying joiners or combining marks', () => {
    for (const text of [' hello ', 'a\u200bb', 'e\u0301', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}']) {
      expect(conversationPacket({ ...validRaw(), text }).text).toBe(text);
    }
  });

  it('refuses embedded bidi or control characters in visible prose', () => {
    const spoofed = [
      'pay alice\u202eevil\u202c now',
      'hello\u2066world\u2069',
      'hello\u0007world',
      'hello\u0085world',
      'hello\ufeffworld',
    ];
    for (const text of spoofed) {
      expect(() => conversationPacket({ ...validRaw(), text })).toThrowError(
        /^OFFLINE_INVALID$/,
      );
    }
  });

  it('still accepts multiline prose carrying joiners or combining marks', () => {
    for (const text of [
      'line1\nline2\tok',
      'a\u200bb',
      'e\u0301',
      '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}',
      'مرحبا بالعالم',
      'שלום עולם',
      '你好世界',
      'नमस्ते दुनिया',
      'می\u200cخواهم',
    ]) {
      expect(conversationPacket({ ...validRaw(), text }).text).toBe(text);
    }
  });

  it.each(['hello\ufeffworld', '\u0301\u20dd', '\u2800'])('verifies retained v1 text %j without stranding it, while fresh ingress still refuses', (text) => {
    // A packet that was valid under the baseline v1 rules: build it the way
    // baseline conversationPacket did (same bound digests), then retain the
    // exact serialized rows, as a pre-policy journal would hold them.
    const request = { ...validRaw(), text };
    const { text: _text, reply_to, ...metadata } = request;
    const reference = {
      ...metadata,
      original_id: hash([
        CONVERSATION_VERSION,
        request.source,
        request.actor,
        request.original_key,
      ]),
      request_sha256: hash(request),
    };
    const packet = { reference, text, reply_to };
    const applied = {
      original_id: reference.original_id,
      request_sha256: reference.request_sha256,
      status: 'APPLIED',
      receipt_sha256: hash(['conversation-receipt', reference]),
    };
    const now = request.expires_at_ms - 60_000;
    const stores = [
      new SqliteWorkbenchStore(':memory:', request.source, () => now),
      new SqliteWorkbenchStore(':memory:', request.target, () => now),
      new SqliteWorkbenchStore(':memory:', request.source, () => now),
      new SqliteWorkbenchStore(':memory:', request.target, () => now),
    ];
    try {
      const [sender, recipient, freshSender, freshRecipient] = stores.map(
        (store) => new ConversationJournal(store, () => true),
      );
      const outboxRow = JSON.stringify(packet);
      const inboxRow = JSON.stringify(packet);
      stores[0].sql.exec(
        'INSERT INTO offline_conversation_outbox_v1 VALUES(?,?,?,?,?,?,?,?,NULL,NULL)',
        reference.original_id,
        reference.thread,
        outboxRow,
        'queued',
        0,
        now,
        now,
        0,
      );
      stores[1].sql.exec(
        'INSERT INTO offline_conversation_inbox_v1 VALUES(?,?,?,?)',
        reference.original_id,
        JSON.stringify(reference),
        inboxRow,
        JSON.stringify(applied),
      );

      // Retained verification/recovery: status, exact replay, claim and
      // cancellation on the sender; read and receipt replay on the recipient.
      expect(sender.status(reference.original_id, 'sub')).toMatchObject({
        state: 'queued',
        attempts: 0,
      });
      expect(sender.enqueue(request, 'sub')).toEqual({
        original_id: reference.original_id,
        request_sha256: reference.request_sha256,
      });
      const lease = sender.claim('sub');
      expect(lease?.packet).toEqual(packet);
      sender.assertLease(lease!, 'sub');
      expect(sender.cancel(reference.original_id, 'sub')).toMatchObject({
        status: 'UNKNOWN',
        reason: 'EFFECT_PENDING',
      });
      expect(recipient.read(reference.original_id, 'sub')).toEqual(packet);
      expect(recipient.receive(packet, 'sub')).toEqual(applied);

      // The same text as new ingress is still refused everywhere, and a
      // refused receipt creates no inbox authority.
      expect(() => conversationPacket(request)).toThrowError(/^OFFLINE_INVALID$/);
      expect(() => freshSender.enqueue(request, 'sub')).toThrowError(
        /^OFFLINE_INVALID$/,
      );
      expect(() => freshRecipient.receive(packet, 'sub')).toThrowError(
        /^OFFLINE_INVALID$/,
      );
      expect(freshRecipient.observe(reference, 'sub')).toMatchObject({
        status: 'UNKNOWN',
      });

      // Stored text and bound digests were never normalized or rewritten.
      const storedOut = Array.from(
        stores[0].sql.exec(
          'SELECT packet FROM offline_conversation_outbox_v1 WHERE id=?',
          reference.original_id,
        ),
      )[0] as { packet: string };
      const storedIn = Array.from(
        stores[1].sql.exec(
          'SELECT packet FROM offline_conversation_inbox_v1 WHERE id=?',
          reference.original_id,
        ),
      )[0] as { packet: string };
      expect(storedOut.packet).toBe(outboxRow);
      expect(storedIn.packet).toBe(inboxRow);
    } finally {
      for (const store of stores) store.close();
    }
  });

  it('preserves complete subdivision flags while refusing malformed tag sequences', () => {
    for (const text of [
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0077}\u{e006c}\u{e0073}\u{e007f}',
    ]) {
      expect(conversationPacket({ ...validRaw(), text }).text).toBe(text);
    }
    for (const text of [
      'visible\u{e0067}',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0078}\u{e007f}',
    ]) {
      expect(() => conversationPacket({ ...validRaw(), text })).toThrowError(/^OFFLINE_INVALID$/);
    }
  });

  it('still builds a valid packet for canonical inputs', () => {
    const packet = conversationPacket(validRaw());
    expect(packet.text).toBe('hello offline conversation');
    expect(packet.reference.version).toBe(CONVERSATION_VERSION);
    expect(packet.reference.original_id).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
