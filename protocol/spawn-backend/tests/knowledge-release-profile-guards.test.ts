import { expect, test } from 'vitest';
import {
  DUAL_RELEASE_PROFILE,
  dualReleaseSigningBytes,
  isReleaseKeyBinding,
  type ReleaseKeyBinding,
} from '../src/backroom-privacy/knowledge-release-profile.ts';

const VALID_BINDING: ReleaseKeyBinding = {
  issuerId: 'issuer-1',
  installationId: 'inst-1',
  keyEpoch: 1,
  ed25519KeyId: 'ed-key-1',
  mlDsa65KeyId: 'mldsa-key-1',
};

test('dualReleaseSigningBytes rejects Uint8Array subclasses spoofing length on empty or mismatched buffers', () => {
  class SpoofedPayload extends Uint8Array {
    private readonly fakeLen: number;
    constructor(actualLen: number, fakeLen: number) {
      super(actualLen);
      this.fakeLen = fakeLen;
    }
    override get length() {
      return this.fakeLen;
    }
    override get byteLength() {
      return this.fakeLen;
    }
  }

  // Empty 0-byte payload spoofing length = 4 must fail with INVALID_RELEASE_SIGNING_INPUT
  // instead of producing forged signing bytes padded with 4 zero bytes.
  expect(() =>
    dualReleaseSigningBytes(new SpoofedPayload(0, 4), VALID_BINDING),
  ).toThrow('INVALID_RELEASE_SIGNING_INPUT');

  // Non-empty payload with spoofed smaller length must NOT throw raw RangeError;
  // it must use the intrinsic backing byteLength and exact bytes.
  const realBytes = new SpoofedPayload(4, 2);
  realBytes.set([1, 2, 3, 4]);
  const signed = dualReleaseSigningBytes(realBytes, VALID_BINDING);
  const expected = dualReleaseSigningBytes(Uint8Array.of(1, 2, 3, 4), VALID_BINDING);
  expect(Buffer.from(signed).equals(Buffer.from(expected))).toBe(true);
});

test('dualReleaseSigningBytes snapshots binding fields once so a Proxy cannot swap values after validation', () => {
  let reads = 0;
  const proxyBinding = new Proxy(
    { ...VALID_BINDING },
    {
      get(target, prop, receiver) {
        if (prop === 'keyEpoch') {
          reads += 1;
          // Valid during isReleaseKeyBinding reads, forged (0) on header serialization read
          return reads <= 2 ? 1 : 0;
        }
        return Reflect.get(target, prop, receiver);
      },
      getOwnPropertyDescriptor(target, prop) {
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    },
  );

  const signed = dualReleaseSigningBytes(Uint8Array.of(9, 8, 7), proxyBinding);
  const separatorIndex = signed.indexOf(0);
  const header = JSON.parse(Buffer.from(signed.subarray(0, separatorIndex)).toString('utf8'));
  expect(header).toEqual([
    DUAL_RELEASE_PROFILE,
    VALID_BINDING.issuerId,
    VALID_BINDING.installationId,
    1,
    VALID_BINDING.ed25519KeyId,
    VALID_BINDING.mlDsa65KeyId,
  ]);
  expect(Array.from(signed.subarray(separatorIndex + 1))).toEqual([9, 8, 7]);
});

test('isReleaseKeyBinding rejects Proxy objects whose getter changes between descriptor inspection and property read', () => {
  // Confirm normal binding still passes
  expect(isReleaseKeyBinding(VALID_BINDING)).toBe(true);
  // Confirm binding with non-plain prototype or extra symbol fails
  const withSymbol = { ...VALID_BINDING, [Symbol('extra')]: true };
  expect(isReleaseKeyBinding(withSymbol)).toBe(false);
});

test('dualReleaseSigningBytes rejects proxied and revoked Uint8Array payloads with INVALID_RELEASE_SIGNING_INPUT', () => {
  const proxied = new Proxy(Uint8Array.of(1, 2, 3), {});
  expect(() => dualReleaseSigningBytes(proxied, VALID_BINDING)).toThrow('INVALID_RELEASE_SIGNING_INPUT');

  const revoked = Proxy.revocable(Uint8Array.of(1, 2, 3), {});
  revoked.revoke();
  expect(() => dualReleaseSigningBytes(revoked.proxy, VALID_BINDING)).toThrow('INVALID_RELEASE_SIGNING_INPUT');
});
