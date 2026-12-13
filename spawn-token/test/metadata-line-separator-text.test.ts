import { describe, expect, it } from 'vitest';
import { validatePublicMetadata, validateText } from '../src/metadata.js';

// U+2028/U+2029 are line/paragraph separators (Zl/Zp), not controls or
// format characters, so validateText's C0/C1 + bidi regex let them through:
// a token name like "Neon\u2028Karaoke" was accepted and renders on two
// lines on the token page and in wallets, the same single-line display
// spoof mods/check.mjs refuses for mod names. New writes only: 'stored'
// re-reads and 'visible' free text keep the old rule.
const metadata = {
  name: 'Neon Karaoke',
  symbol: 'SPWN',
  description: 'Fictional archivist',
  image: 'https://assets.example.org/image.png',
  showName: true,
  createdOn: 'https://spawn.example.org',
};

describe('validateText refuses line/paragraph separators in new text', () => {
  it.each([
    ['U+2028 in a name', 'Neon\u2028Karaoke'],
    ['U+2029 in a name', 'Neon\u2029Karaoke'],
  ])('refuses %s', (_label, value) => {
    expect(() => validateText(value, 32, 'INVALID_NAME')).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
    expect(() => validatePublicMetadata({ ...metadata, name: value })).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
  });

  it('refuses a separator in a symbol', () => {
    expect(() => validatePublicMetadata({ ...metadata, symbol: 'SP\u2028WN' })).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_SYMBOL' }),
    );
  });

  it('still accepts a normal name, stored re-reads and visible free text', () => {
    expect(() => validateText('Neon Karaoke', 32, 'INVALID_NAME')).not.toThrow();
    expect(() => validateText('Neon\u2028Karaoke', 32, 'INVALID_NAME', { zeroWidth: 'stored' })).not.toThrow();
    expect(() => validateText('First line\u2028second line', 2000, 'INVALID_PROPOSAL_REASON', { zeroWidth: 'visible' })).not.toThrow();
  });
});
