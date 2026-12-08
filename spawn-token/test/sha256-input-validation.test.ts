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
});
