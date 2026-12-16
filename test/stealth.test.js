import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeys, keysFrom, parseMetaAddress, computeStealthAddress, isMine, stealthPrivateKey, addressOfKey, decodeAnnouncement, ANNOUNCEMENT_TOPIC } from '../engine/stealth.js';

test('stealth: payer and recipient agree; others see nothing', () => {
  const me = generateKeys();
  const other = generateKeys();
  const pay = computeStealthAddress(me.metaAddress);
  assert.match(pay.stealthAddress, /^0x[0-9a-f]{40}$/);
  assert.equal(pay.ephemeralPubKey.length, 2 + 66);
  assert.equal(isMine(pay, me.viewingKey, me.spendingPubKey), true);
  assert.equal(isMine(pay, other.viewingKey, other.spendingPubKey), false);
  const k = stealthPrivateKey(me.spendingKey, me.viewingKey, pay.ephemeralPubKey);
  assert.equal(addressOfKey(k), pay.stealthAddress);
  // Two payments to the same meta-address land on unrelated addresses.
  assert.notEqual(computeStealthAddress(me.metaAddress).stealthAddress, pay.stealthAddress);
});

test('stealth: deterministic for a fixed ephemeral key', () => {
  const me = keysFrom(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`);
  const a = computeStealthAddress(me.metaAddress, `0x${'33'.repeat(32)}`);
  const b = computeStealthAddress(me.metaAddress, `0x${'33'.repeat(32)}`);
  assert.deepEqual(a, b);
  assert.equal(parseMetaAddress(me.metaAddress).viewingPubKey, me.viewingPubKey);
  assert.throws(() => parseMetaAddress('st:eth:0x1234'));
});

test('stealth: decodes an Announcement log', () => {
  const eph = `02${'ab'.repeat(32)}`;
  const meta = `7f${'ee'.repeat(4)}`;
  const enc = (h) => `${(h.length / 2).toString(16).padStart(64, '0')}${h.padEnd(Math.ceil(h.length / 64) * 64, '0')}`;
  const data = `0x${(64).toString(16).padStart(64, '0')}${(64 + 32 + 64).toString(16).padStart(64, '0')}${enc(eph)}${enc(meta)}`;
  const log = { topics: [ANNOUNCEMENT_TOPIC, `0x${'0'.repeat(63)}1`, `0x${'0'.repeat(24)}${'5'.repeat(40)}`, `0x${'0'.repeat(24)}${'c'.repeat(40)}`], data, transactionHash: '0x1', blockNumber: '0x2' };
  const a = decodeAnnouncement(log);
  assert.equal(a.ephemeralPubKey, `0x${eph}`);
  assert.equal(a.viewTag, '0x7f');
  assert.equal(a.stealthAddress, `0x${'5'.repeat(40)}`);
  assert.equal(a.schemeId, 1n);
});
