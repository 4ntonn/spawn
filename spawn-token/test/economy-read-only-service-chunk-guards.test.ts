import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { createEconomyReadOnlyService, type EconomyReadOnlyConnection } from '../src/economy/read-only-service.js';

const GENESIS = 'FIXTURE_GENESIS';

function fixture() {
  const getGenesisHash = vi.fn(async () => GENESIS);
  const connection = {
    getGenesisHash,
    getSignatureStatuses: vi.fn(async () => ({ value: [null] })),
    getTransaction: vi.fn(async () => null),
    getMultipleAccountsInfoAndContext: vi.fn(async () => ({ context: { slot: 50 }, value: [null, null, null, null] })),
  } as unknown as EconomyReadOnlyConnection;
  return { service: createEconomyReadOnlyService(connection, { devnet: GENESIS }), getGenesisHash };
}

function streamRequest(chunks: readonly unknown[], onCancel?: () => void): Request {
  let index = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
  return {
    url: 'https://fixture.internal/economy/genesis',
    method: 'POST',
    body: stream,
  } as unknown as Request;
}

describe('createEconomyReadOnlyService request stream chunk validation', () => {
  it('cannot expand a bounded chunk through an overridden iterator', async () => {
    const f = fixture();
    const chunk = new Uint8Array([0x58]);
    const payload = new TextEncoder().encode(' '.repeat(8192) + '{}');
    const iterate = vi.fn(function* () { yield* payload; });
    Object.defineProperty(chunk, Symbol.iterator, { value: iterate });

    const response = await f.service.fetch(streamRequest([chunk]));
    expect(response.status).toBe(422);
    expect(iterate).not.toHaveBeenCalled();
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it('reads valid intrinsic bytes without consulting a throwing iterator getter', async () => {
    const f = fixture();
    const chunk = new TextEncoder().encode('{}');
    const iterator = vi.fn(() => { throw new Error('iterator unavailable'); });
    Object.defineProperty(chunk, Symbol.iterator, { get: iterator });

    const response = await f.service.fetch(streamRequest([chunk]));
    expect(response.status).toBe(200);
    expect(iterator).not.toHaveBeenCalled();
    expect(f.getGenesisHash).toHaveBeenCalledTimes(1);
  });

  it('validates and copies the same single-read chunk value', async () => {
    const f = fixture();
    let valueReads = 0;
    let reads = 0;
    const item = { done: false, get value() {
      valueReads++;
      return valueReads === 1 ? new TextEncoder().encode('{}') : new Uint8Array(8193);
    } };
    const reader = {
      async read() { return reads++ === 0 ? item : { done: true }; },
      async cancel() {},
      releaseLock() {},
    };
    const request = { url: 'https://fixture.internal/economy/genesis', method: 'POST',
      body: { getReader() { return reader; } } } as unknown as Request;

    const response = await f.service.fetch(request);
    expect(response.status).toBe(200);
    expect(valueReads).toBe(1);
    expect(f.getGenesisHash).toHaveBeenCalledTimes(1);
  });

  it('accepts valid cross-realm Uint8Array body chunks instead of rejecting them with 422', async () => {
    const f = fixture();
    const crossRealm = vm.runInNewContext('new Uint8Array([0x7b, 0x7d])') as Uint8Array;
    expect(crossRealm instanceof Uint8Array).toBe(false);

    const response = await f.service.fetch(streamRequest([crossRealm]));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: GENESIS });
    expect(f.getGenesisHash).toHaveBeenCalledTimes(1);
  });

  it('rejects a detached Uint8Array chunk with 422 and cancels the stream immediately before reading further chunks', async () => {
    const f = fixture();
    let cancelCalled = false;
    let readsAfterDetached = 0;
    const validPrefix = new TextEncoder().encode('{');
    const detached = new Uint8Array([0x20, 0x20]);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          step = 1;
          controller.enqueue(validPrefix);
        } else if (step === 1) {
          step = 2;
          controller.enqueue(detached);
        } else {
          readsAfterDetached += 1;
          controller.enqueue(new TextEncoder().encode('}'));
          controller.close();
        }
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const req = {
      url: 'https://fixture.internal/economy/genesis',
      method: 'POST',
      body: stream,
    } as unknown as Request;

    const response = await f.service.fetch(req);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    expect(cancelCalled).toBe(true);
    expect(readsAfterDetached).toBe(0);
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it('snapshots each chunk before awaiting the next read so a reused stream buffer cannot mutate earlier bytes', async () => {
    const f = fixture();
    const shared = new Uint8Array([0x7b]); // '{'
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          step = 1;
          controller.enqueue(shared);
        } else if (step === 1) {
          step = 2;
          // Overwrite the previously yielded buffer in-place before sending '}'.
          shared[0] = 0x58; // 'X'
          controller.enqueue(new Uint8Array([0x7d])); // '}'
        } else {
          controller.close();
        }
      },
    });
    const req = {
      url: 'https://fixture.internal/economy/genesis',
      method: 'POST',
      body: stream,
    } as unknown as Request;

    const response = await f.service.fetch(req);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: GENESIS });
    expect(f.getGenesisHash).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty chunk with 422 instead of reading empty chunks forever', async () => {
    const f = fixture();
    let cancelCalled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        // The 8192-byte cap bounds bytes, not chunk count: empty chunks
        // never advance it, so this stream would otherwise be read (and
        // retained) without limit before the valid body ever arrives.
        if (pulls <= 5000) controller.enqueue(new Uint8Array(0));
        else if (pulls === 5001) controller.enqueue(new TextEncoder().encode('{}'));
        else controller.close();
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const req = {
      url: 'https://fixture.internal/economy/genesis',
      method: 'POST',
      body: stream,
    } as unknown as Request;

    const response = await f.service.fetch(req);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    expect(cancelCalled).toBe(true);
    expect(pulls).toBeLessThan(5000);
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it('still rejects non-Uint8Array TypedArrays and spoofed byteLength objects with 422', async () => {
    const f = fixture();
    const bogusChunks: unknown[] = [
      new Uint16Array([0x7d7b]),
      new Int8Array([0x7b, 0x7d]),
      new DataView(new Uint8Array([0x7b, 0x7d]).buffer),
      { byteLength: 2, 0: 0x7b, 1: 0x7d },
    ];
    for (const chunk of bogusChunks) {
      let cancelCalled = false;
      const response = await f.service.fetch(
        streamRequest([chunk], () => {
          cancelCalled = true;
        }),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
      expect(cancelCalled).toBe(true);
    }
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it('cancels the stream and returns 422 on revoked Proxy chunks and out-of-bounds resized ArrayBuffer views', async () => {
    const f = fixture();
    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([0x7b, 0x7d]), {});
    revoke();
    const ResizableArrayBuffer = ArrayBuffer as unknown as new (
      byteLength: number,
      options?: { maxByteLength?: number },
    ) => ArrayBuffer & { resize(n: number): void };
    const rab = new ResizableArrayBuffer(8, { maxByteLength: 16 });
    const oob = new Uint8Array(rab, 0, 8);
    rab.resize(2);

    for (const bad of [revoked, oob]) {
      let cancelCalled = false;
      const response = await f.service.fetch(
        streamRequest([bad], () => {
          cancelCalled = true;
        }),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
      expect(cancelCalled).toBe(true);
    }
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it.each(['done', 'value'] as const)('cancels the stream and returns 422 when a chunk result throws from its %s getter', async (field) => {
    const f = fixture();
    let cancelCalled = false;
    let reads = 0;
    const throwingItem = Object.defineProperty({ done: false, value: undefined }, field, {
      get() { throw new Error('chunk getter exploded'); },
    });
    const reader = {
      async read() {
        return reads++ === 0 ? throwingItem : { done: true };
      },
      async cancel() {
        cancelCalled = true;
      },
      releaseLock() {},
    };
    const request = {
      url: 'https://fixture.internal/economy/genesis',
      method: 'POST',
      body: { getReader: () => reader },
    } as unknown as Request;

    const response = await f.service.fetch(request);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    expect(cancelCalled).toBe(true);
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });
});
