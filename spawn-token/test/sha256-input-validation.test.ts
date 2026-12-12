import { describe, expect, it } from 'vitest';
import { LaunchError, sha256 } from '../src/metadata.js';

describe('sha256 runtime input validation', () => {
  it('hashes strings and Uint8Array buffers identically', async () => {
    const fromString = await sha256('spawn');
    const fromBytes = await sha256(new TextEncoder().encode('spawn'));
    expect(fromString).toBe(fromBytes);
  });

  it('rejects non-string, non-Uint8Array values with LaunchError instead of silently hashing empty bytes', async () => {
    for (const invalid of [null, undefined, 123, {}, [1, 2, 3], true]) {
      await expect(
        sha256(invalid as unknown as Uint8Array),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof LaunchError && err.code === 'INVALID_HASH_INPUT',
      );
    }
  });

  it('accepts Uint8Array subclasses with custom Symbol.toStringTag and rejects spoofed tags or detached buffers', async () => {
    class TaggedBytes extends Uint8Array {
      get [Symbol.toStringTag](): any {
        return 'CustomDiagnosticBytes';
      }
    }
    const tagged = new TaggedBytes([115, 112, 97, 119, 110]);
    expect(await sha256(tagged)).toBe(await sha256('spawn'));

    const spoofed = { [Symbol.toStringTag]: 'Uint8Array', length: 0 };
    await expect(
      sha256(spoofed as unknown as Uint8Array),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LaunchError && err.code === 'INVALID_HASH_INPUT',
    );

    const detached = new Uint8Array([1, 2, 3]);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    await expect(sha256(detached)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LaunchError && err.code === 'INVALID_HASH_INPUT',
    );
  });

  it('rejects revoked Proxy and out-of-bounds resized buffers, and ignores forged subclass iterators', async () => {
    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3]), {});
    revoke();
    const ResizableArrayBuffer = ArrayBuffer as unknown as new (
      byteLength: number,
      options?: { maxByteLength?: number },
    ) => ArrayBuffer & { resize(n: number): void };
    const rab = new ResizableArrayBuffer(8, { maxByteLength: 16 });
    const oob = new Uint8Array(rab, 0, 8);
    rab.resize(2);

    for (const bad of [revoked, oob]) {
      await expect(sha256(bad)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof LaunchError && err.code === 'INVALID_HASH_INPUT',
      );
    }

    class ForgedIteratorBytes extends Uint8Array {
      override *[Symbol.iterator](): ArrayIterator<number> {
        yield 0xde;
        yield 0xad;
      }
    }
    const forged = new ForgedIteratorBytes([115, 112, 97, 119, 110]);
    expect(await sha256(forged)).toBe(await sha256('spawn'));
  });
});
