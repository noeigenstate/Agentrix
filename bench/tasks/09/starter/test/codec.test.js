import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeBase32, decodeBase32, encodeBase64Url, decodeBase64Url, encodeVarint, decodeVarint, encodeTlvFrame, decodeTlvFrame } from '../src/codec.js';

const utf8 = text => new TextEncoder().encode(text);

test('Base32 encodes with padding and decodes back', () => {
  assert.equal(encodeBase32(utf8('foo')), 'MZXW6===');
  assert.deepEqual(decodeBase32('MZXW6==='), utf8('foo'));
});

test('Base64URL uses - and _ and no padding', () => {
  assert.equal(encodeBase64Url(Uint8Array.of(0xfa, 0xfb)), '-vs');
  assert.deepEqual(decodeBase64Url('-vs'), Uint8Array.of(0xfa, 0xfb));
});

test('varints and TLV frames round-trip', () => {
  assert.deepEqual(encodeVarint(150), Uint8Array.of(0x96, 0x01));
  assert.deepEqual(decodeVarint(Uint8Array.of(0x96, 0x01)), { value: 150, bytesRead: 2 });
  const records = [{ tag: 1, value: utf8('hi') }, { tag: 2, value: Uint8Array.of(7) }];
  assert.deepEqual(decodeTlvFrame(encodeTlvFrame(records)), records);
});
