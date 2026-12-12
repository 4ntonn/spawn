'use strict';
// Copyright 2026 SPAWN
// SPDX-License-Identifier: Apache-2.0

// Pure JavaScript stand-in for bigint-buffer. Upstream 1.1.5 has no patched
// release. GHSA-3gc7-fjrx-p6mg is in the native toBigIntLE binding, which this
// package does not build or load.

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer').get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;

function copyBytes(value) {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Expected a Buffer or Uint8Array');
  }
  let tag;
  try {
    tag = typedArrayTag.call(value);
  } catch {
    throw new TypeError('Expected a Buffer or Uint8Array');
  }
  if (tag !== 'Uint8Array') {
    throw new TypeError('Expected a Buffer or Uint8Array');
  }
  const buf = typedArrayBuffer.call(value);
  const view = new Uint8Array(buf, typedArrayByteOffset.call(value), typedArrayByteLength.call(value));
  return Buffer.from(view);
}

function toBigIntLE(buf) {
  const reversed = copyBytes(buf);
  reversed.reverse();
  const hex = reversed.toString('hex');
  if (hex.length === 0) return 0n;
  return BigInt(`0x${hex}`);
}

function toBigIntBE(buf) {
  const hex = copyBytes(buf).toString('hex');
  if (hex.length === 0) return 0n;
  return BigInt(`0x${hex}`);
}

function toBufferBE(num, width) {
  if (typeof num !== 'bigint') throw new TypeError('Expected a BigInt');
  if (!Number.isSafeInteger(width) || width < 0) throw new RangeError('Invalid width');
  if (num < 0n) throw new RangeError('Negative BigInt is not supported');
  if (width === 0) return Buffer.alloc(0);
  const hex = num.toString(16).padStart(width * 2, '0');
  return Buffer.from(hex.slice(-width * 2), 'hex');
}

function toBufferLE(num, width) {
  const buffer = toBufferBE(num, width);
  buffer.reverse();
  return buffer;
}

module.exports = { toBigIntLE, toBigIntBE, toBufferLE, toBufferBE };
