import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const substitute = require('bigint-buffer') as {
  toBigIntLE: (buf: Buffer) => bigint;
  toBigIntBE: (buf: Buffer) => bigint;
  toBufferLE: (num: bigint, width: number) => Buffer;
  toBufferBE: (num: bigint, width: number) => Buffer;
};
const manifest = require('bigint-buffer/package.json') as { version: string; dependencies?: unknown; description: string };

describe('bigint-buffer substitute', () => {
  it('is the in-repo package and does not depend on the native binding', () => {
    expect(manifest.version).toBe('1.1.6');
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.description).toMatch(/not an upstream release/);
  });

  it('round-trips the widths solana buffer-layout-utils asks for', () => {
    for (const width of [8, 16, 24, 32]) {
      const value = (1n << BigInt(width * 8 - 1)) + 0x1234n;
      expect(substitute.toBigIntLE(substitute.toBufferLE(value, width))).toBe(value);
      expect(substitute.toBigIntBE(substitute.toBufferBE(value, width))).toBe(value);
    }
    expect(substitute.toBigIntLE(Buffer.from([0x01, 0x00]))).toBe(1n);
    expect(substitute.toBigIntBE(Buffer.alloc(0))).toBe(0n);
    expect(substitute.toBufferLE(0n, 8).equals(Buffer.alloc(8))).toBe(true);
  });

  it('retains the least-significant bytes when a BigInt exceeds the target width', () => {
    expect(substitute.toBufferBE(0x123456n, 2)).toEqual(Buffer.from([0x34, 0x56]));
    expect(substitute.toBufferBE(0x12345n, 2)).toEqual(Buffer.from([0x23, 0x45]));
    expect(substitute.toBufferLE(0x12345n, 2)).toEqual(Buffer.from([0x45, 0x23]));
    expect(substitute.toBufferLE(0x101n, 1)).toEqual(Buffer.from([0x01]));
    expect(substitute.toBufferBE(0x1234n, 0)).toEqual(Buffer.alloc(0));
    expect(substitute.toBufferLE(0x1234n, 0)).toEqual(Buffer.alloc(0));
  });

  it('decodes the selected bytes of an attached buffer with custom metadata', () => {
    const backing = new ArrayBuffer(4);
    Object.defineProperty(backing, 'detached', { value: true });
    const bytes = Buffer.from(backing, 1, 2);
    bytes.set([1, 2]);

    expect(substitute.toBigIntLE(bytes)).toBe(0x0201n);
    expect(substitute.toBigIntBE(bytes)).toBe(0x0102n);
    expect([...bytes]).toEqual([1, 2]);
  });

  it('accepts cross-realm Uint8Array and rejects detached buffers and non-Uint8Array inputs', async () => {
    const vm = await import('node:vm');
    const crossRealm = vm.runInNewContext('new Uint8Array([0x01, 0x02])') as Buffer;
    expect(substitute.toBigIntLE(crossRealm)).toBe(0x0201n);
    expect(substitute.toBigIntBE(crossRealm)).toBe(0x0102n);

    const ab = new ArrayBuffer(4);
    const view = new Uint8Array(ab);
    view.set([1, 2, 3, 4]);
    structuredClone(ab, { transfer: [ab] });
    expect(() => substitute.toBigIntLE(view as unknown as Buffer)).toThrow(TypeError);
    expect(() => substitute.toBigIntBE(view as unknown as Buffer)).toThrow(TypeError);

    const bufAb = new ArrayBuffer(4);
    const detachedBuf = Buffer.from(bufAb);
    detachedBuf.set([1, 2, 3, 4]);
    expect(Buffer.isBuffer(detachedBuf)).toBe(true);
    structuredClone(bufAb, { transfer: [bufAb] });
    expect(() => new Uint8Array(bufAb)).toThrow(TypeError);
    expect(() => substitute.toBigIntLE(detachedBuf)).toThrow(TypeError);
    expect(() => substitute.toBigIntBE(detachedBuf)).toThrow(TypeError);

    const slicedAb = new ArrayBuffer(8);
    const detachedSliceBuf = Buffer.from(slicedAb, 2, 4);
    detachedSliceBuf.set([5, 6, 7, 8]);
    expect(Buffer.isBuffer(detachedSliceBuf)).toBe(true);
    structuredClone(slicedAb, { transfer: [slicedAb] });
    expect(() => new Uint8Array(slicedAb)).toThrow(TypeError);
    expect(() => substitute.toBigIntLE(detachedSliceBuf)).toThrow(TypeError);
    expect(() => substitute.toBigIntBE(detachedSliceBuf)).toThrow(TypeError);

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1]), {});
    revoke();
    expect(() => substitute.toBigIntLE(revoked as unknown as Buffer)).toThrow(TypeError);
    expect(() => substitute.toBigIntBE(new Uint16Array([1]) as unknown as Buffer)).toThrow(TypeError);
  });
});
