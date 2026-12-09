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

  it('still builds a valid packet for canonical inputs', () => {
    const packet = conversationPacket(validRaw());
    expect(packet.text).toBe('hello offline conversation');
    expect(packet.reference.version).toBe(CONVERSATION_VERSION);
    expect(packet.reference.original_id).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
