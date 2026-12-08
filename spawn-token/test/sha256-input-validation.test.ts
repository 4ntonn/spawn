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
});
