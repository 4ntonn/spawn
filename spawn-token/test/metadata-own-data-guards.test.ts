import { describe, expect, it } from 'vitest';
import { LaunchError, validatePublicMetadata } from '../src/metadata.js';

const validBase = () => ({
  name: 'Spawn Agent',
  symbol: 'SPAWN',
  description: 'Public metadata fixture.',
  image: 'https://assets.example.com/spawn.png',
  showName: true,
  createdOn: 'https://spawn.example.com/agents/1',
  website: 'https://spawn.example.com',
});

describe('validatePublicMetadata own-data and prototype guards', () => {
  it('rejects getter accessors that could swap image or website URLs after validation (TOCTOU)', () => {
    let imageReads = 0;
    const evilImage = {
      ...validBase(),
      get image() {
        imageReads++;
        return imageReads === 1
          ? 'https://assets.example.com/spawn.png'
          : 'http://127.0.0.1/internal-secret';
      },
    };
    expect(() => validatePublicMetadata(evilImage)).toThrow(LaunchError);
    expect(() => validatePublicMetadata(evilImage)).toThrow('INVALID_METADATA');

    let websiteReads = 0;
    const evilWebsite = {
      ...validBase(),
      get website() {
        websiteReads++;
        return websiteReads === 1
          ? 'https://spawn.example.com'
          : 'javascript:alert(1)';
      },
    };
    expect(() => validatePublicMetadata(evilWebsite)).toThrow(LaunchError);
    expect(() => validatePublicMetadata(evilWebsite)).toThrow('INVALID_METADATA');
  });

  it('rejects custom prototypes and prototype-inherited metadata fields', () => {
    const inherited = Object.create(validBase());
    expect(() => validatePublicMetadata(inherited)).toThrow('INVALID_METADATA');

    class CustomMetadata {
      name = 'Spawn Agent';
      symbol = 'SPAWN';
      description = 'Public metadata fixture.';
      image = 'https://assets.example.com/spawn.png';
      showName = true;
      createdOn = 'https://spawn.example.com/agents/1';
    }
    expect(() => validatePublicMetadata(new CustomMetadata())).toThrow('INVALID_METADATA');
  });

  it('rejects non-enumerable and symbol properties attached to metadata objects', () => {
    const withHidden = validBase();
    Object.defineProperty(withHidden, 'private_key', {
      value: 'secret',
      enumerable: false,
      configurable: true,
    });
    expect(() => validatePublicMetadata(withHidden)).toThrow('PRIVATE_OR_UNKNOWN_METADATA_FIELD');

    const withSymbol = { ...validBase(), [Symbol('secret')]: 'hidden' };
    expect(() => validatePublicMetadata(withSymbol)).toThrow('PRIVATE_OR_UNKNOWN_METADATA_FIELD');
  });

  it('still accepts plain and null-prototype metadata objects with own enumerable data fields', () => {
    const plain = validatePublicMetadata(validBase());
    const nullProto = validatePublicMetadata(Object.assign(Object.create(null), validBase()));
    expect(plain).toEqual(validBase());
    expect(nullProto).toEqual(validBase());
    expect(Object.isFrozen(plain)).toBe(true);
  });
});
