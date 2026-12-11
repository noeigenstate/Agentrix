import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIpv4, formatIpv4, parseCidr, containsIp, overlapsCidr, splitCidr } from '../src/cidr.js';

test('parses and formats addresses and blocks', () => {
  assert.equal(parseIpv4('192.168.1.10'), 3232235786);
  assert.equal(formatIpv4(3232235786), '192.168.1.10');
  const block = parseCidr('192.168.1.10/24');
  assert.equal(block.normalized, '192.168.1.0/24');
  assert.equal(block.broadcast, '192.168.1.255');
  assert.equal(block.mask, '255.255.255.0');
  assert.equal(block.usableCount, 254);
});

test('checks containment and overlap', () => {
  assert.equal(containsIp('10.0.0.0/8', '10.20.30.40'), true);
  assert.equal(containsIp('10.0.0.0/8', '11.0.0.1'), false);
  assert.equal(overlapsCidr('10.0.0.0/16', '10.0.128.0/17'), true);
  assert.equal(overlapsCidr('10.0.0.0/24', '10.0.1.0/24'), false);
});

test('splits a block into smaller ones', () => {
  assert.deepEqual(splitCidr('172.16.0.0/23', 24), ['172.16.0.0/24', '172.16.1.0/24']);
});
