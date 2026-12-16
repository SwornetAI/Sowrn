import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface } from 'ethers';
import { payEthCalldata, planPayout } from '../tools/payout.js';
import { generateKeys, computeStealthAddress } from '../engine/stealth.js';

test('payout: payETH calldata matches the ABI encoder', () => {
  const I = new Interface(['function payETH((address stealthAddress,uint256 amount,bytes ephemeralPubKey,bytes1 viewTag)[] payments) payable']);
  const ps = [0, 1, 2].map((i) => ({ ...computeStealthAddress(generateKeys().metaAddress), amount: 10n ** 15n * BigInt(i + 1) }));
  const ref = I.encodeFunctionData('payETH', [ps.map((p) => [p.stealthAddress, p.amount, p.ephemeralPubKey, p.viewTag])]);
  assert.equal(payEthCalldata(ps), ref);
});

test('payout: pro rata over unpaid points, skips banned, unregistered and small', () => {
  const meta = { a: { metaAddress: 'st:eth:0xa' }, b: { metaAddress: 'st:eth:0xb' }, c: { metaAddress: 'st:eth:0xc' }, d: { metaAddress: 'st:eth:0xd' } };
  const grow = { a: { points: 30 }, b: { points: 10 }, c: { points: 50, banned: true }, e: { points: 100 } };
  const arena = { b: 10, d: 5 };
  const ledger = { paid: { a: 10 } };
  const { payees, totalWei } = planPayout({ grow, arena, meta, ledger, budgetWei: 1000n, minPoints: 10 });
  assert.deepEqual(payees.map((p) => [p.id, p.points, p.amount]), [['a', 20, 500n], ['b', 20, 500n]]);
  assert.equal(totalWei, 1000n);
  assert.equal(planPayout({ grow: {}, budgetWei: 1n }).payees.length, 0);
});
