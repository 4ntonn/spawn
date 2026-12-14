import { describe, expect, it } from 'vitest';
import { validatePublicMetadata, validateText } from '../src/metadata.js';

// validateText is the shared gate for token names, symbols, ids, hashes and
// URLs: it already refuses control characters, bidi controls and lone
// surrogates. Zero-width format characters slipped through it, and trim()
// does not remove U+200B, so a name of only U+200B passed the non-empty
// check yet displays blank; U+2060 and U+FEFF likewise let distinct names
// render as the same name. Same gap mods/check.mjs fixed for mod names
// (#1046). U+200C/U+200D stay allowed: real scripts and emoji sequences
// need them.
const zeroWidth: [string, string][] = [
  ['name of only U+200B', '\u200B'],
  ['U+2060 inside a name', 'Neon\u2060Karaoke'],
  ['U+FEFF inside a name', 'Lyrics \ufefffirst'],
  ['symbol of only U+200B', '\u200B'],
];

describe('validateText refuses zero-width format characters', () => {
  it.each(zeroWidth)('%s', (_label, value) => {
    expect(() => validateText(value, 32, 'INVALID_NAME')).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
  });

  it('still accepts a normal name and a ZWJ/ZWNJ name', () => {
    expect(() => validateText('Neon Karaoke', 32, 'INVALID_NAME')).not.toThrow();
    expect(() => validateText('A\u200DB', 32, 'INVALID_NAME')).not.toThrow();
    expect(() => validateText('A\u200CB', 32, 'INVALID_NAME')).not.toThrow();
  });

  it('validatePublicMetadata refuses a name of only U+200B', () => {
    const metadata = {
      name: '\u200B',
      symbol: 'SPWN',
      description: 'Fictional archivist',
      image: 'https://assets.example.org/image.png',
      showName: true,
      createdOn: 'https://spawn.example.org',
    };
    expect(() => validatePublicMetadata(metadata)).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
  });
});

describe('token text refuses Unicode noncharacters', () => {
  it('refuses a name or description carrying a noncharacter', () => {
    expect(() => validateText('Neon\uFDD0Karaoke', 32, 'INVALID_NAME')).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_NAME' }),
    );
    const metadata = {
      name: 'Neon Karaoke',
      symbol: 'SPWN',
      description: 'Fictional\uFFFE archivist',
      image: 'https://assets.example.org/image.png',
      showName: true,
      createdOn: 'https://spawn.example.org',
    };
    expect(() => validatePublicMetadata(metadata)).toThrow(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_DESCRIPTION' }),
    );
  });

  it('keeps stored re-reads and ordinary text working', () => {
    expect(() => validateText('\uFDD0', 32, 'INVALID_NAME', { zeroWidth: 'stored' })).not.toThrow();
    expect(() => validateText('Neon Karaoke', 32, 'INVALID_NAME')).not.toThrow();
  });
});
