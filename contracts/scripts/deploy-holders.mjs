// Headless deploy of the holder layer, run once the Seed token exists:
// PoseidonT3, SemaphoreVerifier, Semaphore (Semaphore's audited v4 contracts,
// unchanged), SeedLock, CanonVote and StealthPayout. Writes dist/holders.json,
// which switches the holder features on in the app and the server.
//
//   TOKEN_ADDRESS=0x... LOCK_UNIT=100000 node --use-system-ca scripts/deploy-holders.mjs
//   DRY_RUN=1 TOKEN_ADDRESS=0x... LOCK_UNIT=100000 node --use-system-ca scripts/deploy-holders.mjs
//
// LOCK_UNIT is whole tokens per membership (one vote). Optional: MIN_LOCK_DAYS
// (7), MAX_LOCK_DAYS (365), ROUND_DAYS (7), ROUND_START (unix seconds; default
// the next 00:00 UTC). DRY_RUN needs no key. The key comes from DEPLOYER_KEY
// (env or .env), is never printed, and must belong to EXPECT_ADDRESS. Progress
// is saved to dist/deployments/<chainId>-holders.json; a rerun resumes.
import { Transaction, addr } from 'micro-eth-signer';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { Interface } from 'ethers';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const root = new URL('../../', import.meta.url);
const RPC = process.env.RPC || 'https://rpc.mainnet.chain.robinhood.com';
const CHAIN_ID = BigInt(process.env.CHAIN_ID || 4663);
const EXPECT = (process.env.EXPECT_ADDRESS || '0x0e6be01c4ADd76EF7DE047D02A11995b06f93aAe').toLowerCase();
const MAX_SPEND = BigInt(Math.round(Number(process.env.MAX_SPEND_ETH || '0.003') * 1e18));
const DRY = process.env.DRY_RUN === '1';
const TOKEN = (process.env.TOKEN_ADDRESS || '').toLowerCase();
const LOCK_UNIT = process.env.LOCK_UNIT;
const MIN_DAYS = Number(process.env.MIN_LOCK_DAYS || 7);
const MAX_DAYS = Number(process.env.MAX_LOCK_DAYS || 365);
const ROUND_DAYS = Number(process.env.ROUND_DAYS || 7);
const STATE_FILE = new URL(`dist/deployments/${CHAIN_ID}-holders.json`, root);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const big = (h) => BigInt(h);
const eth = (wei) => `${(Number(wei) / 1e18).toFixed(8)} ETH`;
const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h);

let rpcId = 0;
async function rpc(method, params = []) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
      const j = await res.json();
      if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { rpc: true });
      return j.result;
    } catch (e) {
      if (e.rpc || attempt >= 4) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
}

async function loadKey() {
  let k = process.env.DEPLOYER_KEY;
  if (!k && existsSync(new URL('.env', root))) {
    const line = (await readFile(new URL('.env', root), 'utf8')).split(/\r?\n/).find((l) => l.startsWith('DEPLOYER_KEY='));
    k = line?.slice('DEPLOYER_KEY='.length).trim().replace(/^["']|["']$/g, '');
  }
  if (!k) throw new Error('DEPLOYER_KEY not set (env var or DEPLOYER_KEY= line in .env).');
  if (!k.startsWith('0x')) k = `0x${k}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error('DEPLOYER_KEY is not a 32-byte hex key.');
  return k;
}

const createAddress = (from, nonce) => {
  const n = BigInt(nonce);
  const nonceRlp = n === 0n ? [0x80] : n < 0x80n ? [Number(n)] : (() => { const b = Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0'), 'hex'); return [0x80 + b.length, ...b]; })();
  const body = [0x94, ...Buffer.from(strip(from), 'hex'), ...nonceRlp];
  return `0x${Buffer.from(keccak_256(Uint8Array.from([0xc0 + body.length, ...body]))).slice(12).toString('hex')}`;
};

const art = async (p) => JSON.parse(await readFile(new URL(`contracts/artifacts/${p}.json`, root), 'utf8'));
function link(a, libs) {
  let code = strip(a.bytecode);
  for (const byName of Object.values(a.linkReferences)) {
    for (const [name, refs] of Object.entries(byName)) {
      if (!libs[name]) throw new Error(`missing library ${name}`);
      for (const { start, length } of refs) code = code.slice(0, start * 2) + strip(libs[name]).toLowerCase() + code.slice((start + length) * 2);
    }
  }
  return `0x${code}`;
}
const deployData = (a, bytecode, args = []) => `${bytecode}${strip(new Interface(a.abi).encodeDeploy(args))}`;

async function main() {
  if (!/^0x[0-9a-f]{40}$/.test(TOKEN)) throw new Error('Set TOKEN_ADDRESS to the launched Seed token.');
  if (!/^[0-9]+$/.test(LOCK_UNIT || '') || BigInt(LOCK_UNIT) === 0n) throw new Error('Set LOCK_UNIT to whole tokens per membership, e.g. 100000.');
  if (!(MIN_DAYS >= 1 && MAX_DAYS >= MIN_DAYS && ROUND_DAYS >= 1)) throw new Error('Bad lock or round days.');
  const chain = big(await rpc('eth_chainId'));
  if (chain !== CHAIN_ID) throw new Error(`RPC chain id ${chain} != expected ${CHAIN_ID}.`);

  const key = DRY ? null : await loadKey();
  const from = DRY ? EXPECT : addr.fromPrivateKey(key).toLowerCase();
  if (from !== EXPECT) throw new Error(`Key belongs to ${from}, expected ${EXPECT}. Refusing to continue.`);

  // The token must be a deployed ERC-20; read its decimals and symbol.
  if (strip(await rpc('eth_getCode', [TOKEN, 'latest'])).length === 0) throw new Error(`No contract at TOKEN_ADDRESS ${TOKEN}.`);
  const erc20 = new Interface(['function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
  const decimals = Number(erc20.decodeFunctionResult('decimals', await rpc('eth_call', [{ to: TOKEN, data: erc20.encodeFunctionData('decimals') }, 'latest']))[0]);
  const symbol = erc20.decodeFunctionResult('symbol', await rpc('eth_call', [{ to: TOKEN, data: erc20.encodeFunctionData('symbol') }, 'latest']))[0];
  const unit = BigInt(LOCK_UNIT) * 10n ** BigInt(decimals);
  const now = Math.floor(Date.now() / 1000);
  const roundStart = Number(process.env.ROUND_START || Math.ceil(now / 86400) * 86400);

  const A = {
    poseidon: await art('poseidon-solidity/PoseidonT3.sol/PoseidonT3'),
    verifier: await art('@semaphore-protocol/contracts/base/SemaphoreVerifier.sol/SemaphoreVerifier'),
    semaphore: await art('@semaphore-protocol/contracts/Semaphore.sol/Semaphore'),
    lock: await art('contracts/SeedLock.sol/SeedLock'),
    vote: await art('contracts/CanonVote.sol/CanonVote'),
    payout: await art('contracts/StealthPayout.sol/StealthPayout'),
  };

  const s = existsSync(STATE_FILE) ? JSON.parse(await readFile(STATE_FILE, 'utf8')) : { chainId: Number(CHAIN_ID), deployer: null, token: TOKEN, contracts: {}, txs: [], spentWei: '0', pending: null };
  if (s.deployer && s.deployer !== from) throw new Error(`State file belongs to ${s.deployer}.`);
  if (s.token !== TOKEN) throw new Error(`State file is for token ${s.token}, not ${TOKEN}.`);
  s.deployer = from;
  s.config ??= { unit: unit.toString(), lockUnitWhole: LOCK_UNIT, decimals, symbol, minDuration: MIN_DAYS * 86400, maxDuration: MAX_DAYS * 86400, roundStart, roundLength: ROUND_DAYS * 86400 };
  const save = async () => { await mkdir(new URL('dist/deployments/', root), { recursive: true }); await writeFile(STATE_FILE, `${JSON.stringify(s, null, 2)}\n`); };
  const cfg = s.config;
  console.log(`deployer ${from}  chain ${chain}  balance ${eth(big(await rpc('eth_getBalance', [from, 'latest'])))}`);
  console.log(`token ${symbol} ${TOKEN}  ${cfg.lockUnitWhole} ${symbol} per vote  lock ${cfg.minDuration / 86400}-${cfg.maxDuration / 86400} days  rounds of ${cfg.roundLength / 86400} days from ${new Date(cfg.roundStart * 1000).toISOString()}`);

  async function send(label, data) {
    let raw = s.pending?.label === label ? s.pending.raw : null;
    let hash = s.pending?.label === label ? s.pending.hash : null;
    if (!raw) {
      const nonce = big(await rpc('eth_getTransactionCount', [from, 'pending']));
      const block = await rpc('eth_getBlockByNumber', ['latest', false]);
      const baseFee = big(block.baseFeePerGas || '0x0');
      const gasPrice = big(await rpc('eth_gasPrice'));
      const maxFee = (baseFee > gasPrice ? baseFee : gasPrice) * 2n;
      const est = big(await rpc('eth_estimateGas', [{ from, data }]));
      const gasLimit = (est * 125n) / 100n;
      const worst = gasLimit * maxFee;
      if (big(s.spentWei) + worst > MAX_SPEND) throw new Error(`${label}: worst case ${eth(worst)} would pass spend cap (${eth(big(s.spentWei))} spent).`);
      if (DRY) { console.log(`DRY  ${label.padEnd(24)} est ${est.toLocaleString().padStart(10)} gas  worst ${eth(worst)}`); return null; }
      const tx = Transaction.prepare({ to: '0x', value: 0n, data, nonce, chainId: CHAIN_ID, maxFeePerGas: maxFee, maxPriorityFeePerGas: 0n, gasLimit }, false);
      const signed = tx.signBy(key);
      raw = signed.toHex();
      hash = signed.hash.startsWith('0x') ? signed.hash : `0x${signed.hash}`;
      s.pending = { label, hash, raw, nonce: Number(nonce) };
      await save();
    } else {
      console.log(`${label}: resuming pending ${hash}`);
    }
    try { await rpc('eth_sendRawTransaction', [raw]); } catch (e) {
      if (!/known|already|nonce too low/i.test(e.message)) throw e;
    }
    console.log(`${label.padEnd(24)} sent ${hash}`);
    let r = null;
    for (let i = 0; !r; i++) {
      await sleep(1500);
      r = await rpc('eth_getTransactionReceipt', [hash]);
      if (!r && i === 120) throw new Error(`${label}: no receipt after 3 minutes. Rerun to keep waiting.`);
    }
    const fee = big(r.gasUsed) * big(r.effectiveGasPrice || '0x0');
    s.spentWei = (big(s.spentWei) + fee).toString();
    s.txs.push({ label, hash, block: Number(big(r.blockNumber)), gasUsed: Number(big(r.gasUsed)), feeWei: fee.toString(), contract: r.contractAddress || null });
    s.pending = null;
    await save();
    if (r.status !== '0x1') throw new Error(`${label} reverted (${hash})`);
    console.log(`${label.padEnd(24)} ok   ${Number(big(r.gasUsed)).toLocaleString().padStart(10)} gas  fee ${eth(fee)}`);
    return r;
  }

  // In a dry run, later contracts depend on addresses that do not exist yet;
  // estimate with predicted addresses where the bytecode needs them.
  let predictedNonce = Number(big(await rpc('eth_getTransactionCount', [from, 'pending'])));
  async function deploy(name, data) {
    if (s.contracts[name]) return s.contracts[name];
    const nonce = s.pending?.label === `deploy ${name}` ? s.pending.nonce : Number(big(await rpc('eth_getTransactionCount', [from, 'pending'])));
    const want = createAddress(from, DRY ? predictedNonce++ : nonce);
    const r = await send(`deploy ${name}`, data);
    if (!r) return want;
    if (r.contractAddress.toLowerCase() !== want) throw new Error(`${name} at ${r.contractAddress}, expected ${want}`);
    s.contracts[name] = want;
    if (!s.fromBlock) s.fromBlock = Number(big(r.blockNumber));
    await save();
    return want;
  }

  const poseidon = await deploy('PoseidonT3', A.poseidon.bytecode);
  const verifier = await deploy('SemaphoreVerifier', A.verifier.bytecode);
  const semaphore = await deploy('Semaphore', deployData(A.semaphore, link(A.semaphore, { PoseidonT3: poseidon }), [verifier]));
  if (DRY) {
    // Everything after Semaphore calls into it, which a dry run cannot do.
    for (const n of ['SeedLock', 'CanonVote', 'StealthPayout']) console.log(`DRY  deploy ${n.padEnd(17)} (needs Semaphore on chain; rehearsed locally)`);
    console.log('\nDry run only: nothing was sent.');
    return;
  }
  const lock = await deploy('SeedLock', deployData(A.lock, A.lock.bytecode, [TOKEN, semaphore, BigInt(cfg.unit), cfg.minDuration, cfg.maxDuration, cfg.roundLength]));
  const lockI = new Interface(A.lock.abi);
  const groupId = Number(lockI.decodeFunctionResult('groupId', await rpc('eth_call', [{ to: lock, data: lockI.encodeFunctionData('groupId') }, 'latest']))[0]);
  const vote = await deploy('CanonVote', deployData(A.vote, A.vote.bytecode, [semaphore, groupId, cfg.roundStart, cfg.roundLength]));
  const payout = await deploy('StealthPayout', A.payout.bytecode);

  // Read back the wiring before switching the app on.
  const call = async (to, a, fn) => new Interface(a.abi).decodeFunctionResult(fn, await rpc('eth_call', [{ to, data: new Interface(a.abi).encodeFunctionData(fn) }, 'latest']))[0];
  if ((await call(lock, A.lock, 'token')).toLowerCase() !== TOKEN) throw new Error('SeedLock token mismatch');
  if ((await call(lock, A.lock, 'semaphore')).toLowerCase() !== semaphore) throw new Error('SeedLock semaphore mismatch');
  if (Number(await call(vote, A.vote, 'groupId')) !== groupId) throw new Error('CanonVote group mismatch');

  const sha = async (p) => createHash('sha256').update(await readFile(new URL(p, root))).digest('hex');
  const config = {
    chainId: Number(CHAIN_ID),
    token: { address: TOKEN, symbol, decimals },
    lock: { address: lock, unit: cfg.unit, unitWhole: cfg.lockUnitWhole, minDuration: cfg.minDuration, maxDuration: cfg.maxDuration },
    semaphore: { address: semaphore, groupId, verifier, poseidon },
    canonVote: { address: vote, roundStart: cfg.roundStart, roundLength: cfg.roundLength },
    stealthPayout: { address: payout },
    fromBlock: s.fromBlock,
    zk: { depth: 20, wasm: 'web/zk/semaphore-20.wasm', zkey: 'web/zk/semaphore-20.zkey', wasmSha256: await sha('web/zk/semaphore-20.wasm'), zkeySha256: await sha('web/zk/semaphore-20.zkey') },
  };
  await writeFile(new URL('dist/holders.json', root), `${JSON.stringify(config, null, 2)}\n`);
  console.log(`\nholder layer live: wrote dist/holders.json. Total spent ${eth(big(s.spentWei))}.`);
}

main().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
