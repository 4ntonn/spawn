import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
// @ts-expect-error verification/execution/delta/*.mjs does not ship .d.ts files
import { extractCertificate } from '../../verification/execution/delta/native-attribution.mjs';

const sha = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

describe('extractCertificate change descriptor guards', () => {
  const source = Buffer.from('-- spawn.delta-w6-certificate.v1 abcd\n', 'utf8');
  const validChange = { bytes: source.length, after_sha256: sha(source) };

  it('extracts certificate from a plain own-data change descriptor', () => {
    expect(extractCertificate(source, validChange)).toEqual(Buffer.from('abcd', 'hex'));
  });

  it('rejects stateful getters, prototype-inherited change objects, and throwing after_sha256 getters with the typed mismatch error', () => {
    let bytesReads = 0;
    const getterChange = { after_sha256: validChange.after_sha256 };
    Object.defineProperty(getterChange, 'bytes', {
      enumerable: true,
      get() {
        bytesReads += 1;
        return bytesReads === 1 ? 1 : source.length;
      },
    });

    const inheritedChange = Object.create(validChange);

    const throwingDigestChange = { bytes: source.length };
    Object.defineProperty(throwingDigestChange, 'after_sha256', {
      enumerable: true,
      get() {
        throw new Error('boom-after-sha256');
      },
    });

    for (const hostile of [getterChange, inheritedChange, throwingDigestChange]) {
      expect(() => extractCertificate(source, hostile)).toThrow(
        'Delta W6 attribution: changed Lean source bytes mismatch',
      );
    }
  });
});
