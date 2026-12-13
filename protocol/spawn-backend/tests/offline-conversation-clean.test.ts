import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_VERSION,
  conversationPacket,
} from '../src/core/offline-conversation.mjs';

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
    ]) {
      expect(conversationPacket({ ...validRaw(), text }).text).toBe(text);
    }
  });

  it('still builds a valid packet for canonical inputs', () => {
    const packet = conversationPacket(validRaw());
    expect(packet.text).toBe('hello offline conversation');
    expect(packet.reference.version).toBe(CONVERSATION_VERSION);
    expect(packet.reference.original_id).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
