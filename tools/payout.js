// Reward payout planner: shares an ETH budget over unpaid Grow and Arena
// points, pays each contributor at a fresh stealth address derived from the
// meta-address they registered, and records what was paid.
//
//   node tools/payout.js --budget-eth 0.05            plan only: writes the batch
//   node tools/payout.js --budget-eth 0.05 --send     also sends it (PAYOUT_KEY)
//
// Options: --min-points N (default 10), --max N payees (default 200),
// --rpc URL, --root DIR. The batch file (data/rewards/batch-<time>.json) holds
// `to`, `value` and `data` for StealthPayout.payETH, so the fund wallet can
// also send it from a browser wallet. The ledger (data/rewards/ledger.json)
// only moves after a confirmed send, so a failed run pays nobody twice.
// PAYOUT_KEY is read from the environment only and never printed.

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { computeStealthAddress } from '../engine/stealth.js';
import { keccakText } from '../engine/holders.js';

const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h);
export const PAY_ETH_SELECTOR = keccakText('payETH((address,uint256,bytes,bytes1)[])').slice(0, 10);

/** ABI-encode payETH(Payment[]) where Payment = (address, uint256, bytes, bytes1). */
export function payEthCalldata(payments) {
  const tuples = payments.map((p) => {
    const eph = strip(p.ephemeralPubKey);
    const padded = eph.padEnd(Math.ceil(eph.length / 64) * 64, '0');
    return word(BigInt(p.stealthAddress)) + word(p.amount) + word(128) + strip(p.viewTag).padEnd(64, '0') + word(eph.length / 2) + padded;
  });
  let offset = 32 * payments.length;
  const offsets = tuples.map((t) => { const o = word(offset); offset += t.length / 2; return o; });
  return `${PAY_ETH_SELECTOR}${word(32)}${word(payments.length)}${offsets.join('')}${tuples.join('')}`;
}

/**
 * Who gets what. Points = Grow points + Arena points; banned Grow
 * contributors get nothing; only contributors with a meta-address and at
 * least minPoints unpaid points are paid. Amounts are pro rata, rounded
 * down; the rounding dust stays in the fund.
 */
export function planPayout({ grow = {}, arena = {}, meta = {}, ledger = { paid: {} }, budgetWei, minPoints = 10, max = 200 }) {
  const ids = new Set([...Object.keys(grow), ...Object.keys(arena)]);
  const rows = [];
  for (const id of ids) {
    if (grow[id]?.banned) continue;
    const total = (grow[id]?.points || 0) + (arena[id] || 0);
    const unpaid = total - (ledger.paid[id] || 0);
    if (unpaid < minPoints || !meta[id]?.metaAddress) continue;
    rows.push({ id, points: unpaid, metaAddress: meta[id].metaAddress });
  }
  rows.sort((a, b) => b.points - a.points || (a.id < b.id ? -1 : 1));
  const chosen = rows.slice(0, max);
  const sum = chosen.reduce((a, r) => a + BigInt(r.points), 0n);
  if (!sum) return { payees: [], totalWei: 0n };
  const payees = chosen.map((r) => ({ ...r, amount: (BigInt(budgetWei) * BigInt(r.points)) / sum })).filter((r) => r.amount > 0n);
  return { payees, totalWei: payees.reduce((a, r) => a + r.amount, 0n) };
}

async function readJson(p, fallback) {
  return existsSync(p) ? JSON.parse(await readFile(p, 'utf8')) : fallback;
}

async function writeLedger(path, ledger) {
  await writeFile(`${path}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
  const root = opt('root', process.cwd());
  const budgetEth = opt('budget-eth');
  if (!budgetEth || !(Number(budgetEth) > 0)) throw new Error('Pass --budget-eth, e.g. --budget-eth 0.05');
  const [whole, frac = ''] = budgetEth.split('.');
  const budgetWei = BigInt(whole) * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18));
  const holders = await readJson(`${root}/dist/holders.json`, null);
  if (!holders?.stealthPayout?.address) throw new Error('dist/holders.json has no StealthPayout address yet (deploy the holder layer first).');

  const grow = await readJson(`${root}/data/grow/contributors.json`, {});
  const arena = await readJson(`${root}/data/arena/points.json`, {});
  const meta = await readJson(`${root}/data/rewards/meta.json`, {});
  const ledgerPath = `${root}/data/rewards/ledger.json`;
  const ledger = await readJson(ledgerPath, { paid: {}, batches: [] });
  if (ledger.pending) throw new Error(`Batch ${ledger.pending.tx} was sent but not confirmed. Check it on chain, then move it into batches or delete ledger.pending.`);
  const { payees, totalWei } = planPayout({ grow, arena, meta, ledger, budgetWei, minPoints: Number(opt('min-points', 10)), max: Number(opt('max', 200)) });
  if (!payees.length) { console.log('Nobody to pay: no contributor has enough unpaid points and a registered reward address.'); return; }

  const payments = payees.map((p) => ({ ...computeStealthAddress(p.metaAddress), amount: p.amount }));
  const batch = {
    createdAt: new Date().toISOString(),
    chainId: holders.chainId,
    to: holders.stealthPayout.address,
    value: totalWei.toString(),
    data: payEthCalldata(payments),
    payees: payees.map((p, i) => ({ id: p.id, points: p.points, amount: p.amount.toString(), stealthAddress: payments[i].stealthAddress })),
    sent: null,
  };
  await mkdir(`${root}/data/rewards`, { recursive: true });
  const file = `${root}/data/rewards/batch-${batch.createdAt.replace(/[:.]/g, '-')}.json`;
  await writeFile(file, `${JSON.stringify(batch, null, 2)}\n`);
  console.log(`${payees.length} payees, ${(Number(totalWei) / 1e18).toFixed(6)} ETH in total. Batch: ${file}`);
  if (!args.includes('--send')) { console.log('Plan only. Rerun with --send and PAYOUT_KEY set to pay it, or send `to`/`value`/`data` from the fund wallet.'); return; }

  const key = process.env.PAYOUT_KEY;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key || '')) throw new Error('PAYOUT_KEY must be set in the environment (0x + 64 hex).');
  const { Transaction, addr } = await import('micro-eth-signer');
  const { rpcClient } = await import('../engine/chain.js');
  const rpc = rpcClient(opt('rpc', 'https://rpc.mainnet.chain.robinhood.com'));
  const from = addr.fromPrivateKey(key);
  const nonce = BigInt(await rpc('eth_getTransactionCount', [from, 'pending']));
  const gasPrice = BigInt(await rpc('eth_gasPrice'));
  const valueHex = `0x${totalWei.toString(16)}`;
  const est = BigInt(await rpc('eth_estimateGas', [{ from, to: batch.to, value: valueHex, data: batch.data }]));
  const tx = Transaction.prepare({ to: batch.to, value: totalWei, data: batch.data, nonce, chainId: BigInt(holders.chainId), maxFeePerGas: gasPrice * 2n, maxPriorityFeePerGas: 0n, gasLimit: (est * 13n) / 10n }, false);
  const signed = tx.signBy(key);
  // Record the tx before sending: if it confirms late, a rerun must not pay twice.
  ledger.pending = { tx: `0x${String(signed.hash).replace(/^0x/, '')}`, file: file.slice(root.length + 1), payees: payees.map((p) => ({ id: p.id, points: p.points })) };
  await writeLedger(ledgerPath, ledger);
  const hash = await rpc('eth_sendRawTransaction', [signed.toHex()]);
  console.log(`sent ${hash}`);
  let rc = null;
  for (let i = 0; i < 120 && !rc; i++) { await new Promise((r) => setTimeout(r, 1500)); rc = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null); }
  if (!rc) throw new Error(`payout not confirmed yet: ${hash}. It stays in ledger.pending until checked.`);
  delete ledger.pending;
  if (rc.status !== '0x1') {
    await writeLedger(ledgerPath, ledger);
    throw new Error(`payout reverted: ${hash}. Nobody was paid.`);
  }
  for (const p of payees) ledger.paid[p.id] = (ledger.paid[p.id] || 0) + p.points;
  ledger.batches.push({ file: file.slice(root.length + 1), tx: hash, value: batch.value, payees: payees.length });
  await writeLedger(ledgerPath, ledger);
  batch.sent = { tx: hash, block: Number(BigInt(rc.blockNumber)) };
  await writeFile(file, `${JSON.stringify(batch, null, 2)}\n`);
  console.log(`confirmed in block ${batch.sent.block}; ledger updated.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
