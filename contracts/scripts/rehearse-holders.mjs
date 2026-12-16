// Holder-layer rehearsal on Hardhat's in-process EVM with the REAL Semaphore
// contracts and REAL zero-knowledge proofs (pinned depth-20 artifacts):
// deploy, lock, rebuild the group from logs, propose and vote through a
// relayer, check a holder pass on the server verifier, pay and sweep a
// stealth reward, then withdraw. A stand-in token replaces the Seed token.
//
//   cd contracts && npx hardhat run scripts/rehearse-holders.mjs
import { network } from 'hardhat';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Interface } from 'ethers';
import { Identity } from '@semaphore-protocol/identity';
import { Group } from '@semaphore-protocol/group';
import { generateProof } from '@semaphore-protocol/proof';
import { Transaction } from 'micro-eth-signer';
import { groupLeaves, voteScope, proposalMessage, proposalId, passScope, passMessage, utcDay, identitySecret } from '../../engine/holders.js';
import { generateKeys, computeStealthAddress, isMine, stealthPrivateKey, addressOfKey, decodeAnnouncement, ANNOUNCEMENT_TOPIC } from '../../engine/stealth.js';
import { verifyProof as serverVerify, closeZk } from '../../tools/zk.js';

const root = new URL('../', import.meta.url);
const art = async (p) => JSON.parse(await readFile(new URL(`artifacts/${p}.json`, root), 'utf8'));
const A = {
  poseidon: await art('poseidon-solidity/PoseidonT3.sol/PoseidonT3'),
  verifier: await art('@semaphore-protocol/contracts/base/SemaphoreVerifier.sol/SemaphoreVerifier'),
  semaphore: await art('@semaphore-protocol/contracts/Semaphore.sol/Semaphore'),
  token: await art('contracts/mocks/MockToken.sol/MockToken'),
  lock: await art('contracts/SeedLock.sol/SeedLock'),
  vote: await art('contracts/CanonVote.sol/CanonVote'),
  payout: await art('contracts/StealthPayout.sol/StealthPayout'),
};
const ARTIFACTS = { wasm: fileURLToPath(new URL('../../web/zk/semaphore-20.wasm', import.meta.url)), zkey: fileURLToPath(new URL('../../web/zk/semaphore-20.zkey', import.meta.url)) };
const DEPTH = 20;
const UNIT = 1000n * 10n ** 18n;
const WEEK = 7 * 86400;

const { provider } = await network.create();
const req = (method, params = []) => provider.request({ method, params });
const [holder, relayer, fund] = await req('eth_accounts');
const chainId = Number(await req('eth_chainId'));
let gasTotal = 0n;
const checks = [];
const ok = (label, cond) => { if (!cond) throw new Error(`FAILED: ${label}`); checks.push(label); console.log(`ok   ${label}`); };

async function send(from, to, data, label, value = 0n) {
  const tx = { from, data, gas: '0xf42400', value: `0x${value.toString(16)}` };
  if (to) tx.to = to;
  const hash = await req('eth_sendTransaction', [tx]);
  const r = await req('eth_getTransactionReceipt', [hash]);
  if (r.status !== '0x1') throw new Error(`${label} reverted`);
  gasTotal += BigInt(r.gasUsed);
  console.log(`     ${label.padEnd(34)} ${BigInt(r.gasUsed).toLocaleString().padStart(11)} gas`);
  return r;
}
async function reverts(from, to, data) {
  try { await req('eth_call', [{ from, to, data }, 'latest']); return false; } catch { return true; }
}
const iface = (a) => new Interface(a.abi);
const deployData = (a, args = []) => {
  const ctor = iface(a).encodeDeploy(args).slice(2);
  return `${a.bytecode}${ctor}`;
};
function link(a, libs) {
  let code = a.bytecode.slice(2);
  for (const [, byName] of Object.entries(a.linkReferences)) {
    for (const [name, refs] of Object.entries(byName)) {
      for (const { start, length } of refs) code = code.slice(0, start * 2) + libs[name].slice(2).toLowerCase() + code.slice((start + length) * 2);
    }
  }
  return { ...a, bytecode: `0x${code}` };
}
const call = async (to, a, fn, args = []) => {
  const I = iface(a);
  const out = await req('eth_call', [{ to, data: I.encodeFunctionData(fn, args) }, 'latest']);
  return I.decodeFunctionResult(fn, out);
};
const now = async () => Number(BigInt((await req('eth_getBlockByNumber', ['latest', false])).timestamp));
const warp = async (s) => { await req('evm_increaseTime', [s]); await req('evm_mine'); };

// ---- deploy ----
console.log('deploy');
const poseidon = (await send(holder, null, A.poseidon.bytecode, 'PoseidonT3')).contractAddress;
const verifier = (await send(holder, null, A.verifier.bytecode, 'SemaphoreVerifier')).contractAddress;
const semaphore = (await send(holder, null, deployData(link(A.semaphore, { PoseidonT3: poseidon }), [verifier]), 'Semaphore')).contractAddress;
const token = (await send(holder, null, deployData(A.token), 'MockToken (stand-in)')).contractAddress;
const lock = (await send(holder, null, deployData(A.lock, [token, semaphore, UNIT, WEEK, 365 * 86400, WEEK]), 'SeedLock')).contractAddress;
const [groupId] = await call(lock, A.lock, 'groupId');
const start = await now();
const vote = (await send(holder, null, deployData(A.vote, [semaphore, groupId, start, WEEK]), 'CanonVote')).contractAddress;
const payout = (await send(holder, null, deployData(A.payout), 'StealthPayout')).contractAddress;

// ---- lock two units with identities derived from a wallet signature ----
console.log('lock');
const sig = await req('personal_sign', [`0x${Buffer.from('Seed holder identity v1').toString('hex')}`, holder]);
const ids = [0, 1].map((i) => new Identity(identitySecret(sig, i)));
await send(holder, token, iface(A.token).encodeFunctionData('mint', [holder, 10n * UNIT]), 'mint stand-in token');
await send(holder, token, iface(A.token).encodeFunctionData('approve', [lock, 2n * UNIT]), 'approve');
await send(holder, lock, iface(A.lock).encodeFunctionData('lock', [2, WEEK, ids.map((i) => i.commitment)]), 'lock 2 units');
// A second holder so the anonymity set is bigger than one wallet.
const other = new Identity('someone else');
await send(holder, token, iface(A.token).encodeFunctionData('approve', [lock, UNIT]), 'approve');
await send(holder, lock, iface(A.lock).encodeFunctionData('lock', [1, WEEK, [other.commitment]]), 'lock 1 unit');

const groupLogs = async () => req('eth_getLogs', [{ address: semaphore, fromBlock: '0x0', toBlock: 'latest' }]);
let group = new Group(groupLeaves(await groupLogs(), groupId));
const [chainRoot] = await call(semaphore, A.semaphore, 'getMerkleTreeRoot', [groupId]);
ok('group rebuilt from logs has the on-chain root', group.root === chainRoot && group.size === 3);

// ---- propose through a relayer (the holder's wallet never touches it) ----
console.log('propose and vote');
const text = 'Privacy is necessary for an open society in the electronic age.';
const contentHash = `0x${Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex')}`;
const uri = 'https://www.activism.net/cypherpunk/manifesto.html';
const title = 'A Cypherpunk\'s Manifesto';
const r0 = 0;
const pScope = voteScope(chainId, vote, 'propose', r0);
const [onchainPScope] = await call(vote, A.vote, 'proposeScope', [r0]);
ok('proposeScope matches the contract', onchainPScope === pScope);
const pMsg = proposalMessage(contentHash, uri, title);
const [onchainMsg] = await call(vote, A.vote, 'proposalMessage', [contentHash, uri, title]);
ok('proposalMessage matches the contract', onchainMsg === pMsg);
const proofTuple = (p) => [p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points];
const pp = await generateProof(ids[0], group, pMsg, pScope, DEPTH, ARTIFACTS);
await send(relayer, vote, iface(A.vote).encodeFunctionData('propose', [contentHash, uri, title, proofTuple(pp)]), 'propose (relayed, real proof)');
const pid = proposalId(1, contentHash);
const [onchainPid] = await call(vote, A.vote, 'proposalId', [1, contentHash]);
ok('proposalId matches the contract', onchainPid === pid);
ok('relayer cannot change the title', await reverts(relayer, vote, iface(A.vote).encodeFunctionData('propose', [contentHash, uri, 'Other', proofTuple(pp)])));

await warp(WEEK);
const vScope = voteScope(chainId, vote, 'vote', 1);
for (const [i, id] of ids.entries()) {
  const vp = await generateProof(id, group, pid, vScope, DEPTH, ARTIFACTS);
  await send(relayer, vote, iface(A.vote).encodeFunctionData('vote', [pid, proofTuple(vp)]), `vote identity ${i} (relayed)`);
}
const again = await generateProof(ids[0], group, pid, vScope, DEPTH, ARTIFACTS);
ok('the same identity cannot vote twice in a round', await reverts(relayer, vote, iface(A.vote).encodeFunctionData('vote', [pid, proofTuple(again)])));
const [, , votes] = await call(vote, A.vote, 'proposals', [pid]);
ok('tally counts one vote per locked unit', Number(votes) === 2);
const bad = proofTuple(again); bad[5] = [...bad[5]]; bad[5][0] = (BigInt(bad[5][0]) + 1n).toString();
ok('a forged proof is rejected on chain', await reverts(relayer, vote, iface(A.vote).encodeFunctionData('vote', [pid, bad])));

// ---- holder pass checked by the server verifier ----
console.log('holder pass');
const session = 'a'.repeat(64);
const pass = await generateProof(ids[1], group, passMessage(session), passScope(chainId, lock, utcDay()), DEPTH, ARTIFACTS);
ok('server verifier accepts the pass', await serverVerify(pass));
ok('pass root is the live group root', BigInt(pass.merkleTreeRoot) === group.root);
ok('pass is bound to its session', !(await serverVerify({ ...pass, message: passMessage('b'.repeat(64)).toString() })));

// ---- stealth reward ----
console.log('stealth reward');
const keys = generateKeys();
const pay = computeStealthAddress(keys.metaAddress);
const amount = 10n ** 16n;
const payment = [[pay.stealthAddress, amount, pay.ephemeralPubKey, pay.viewTag]];
await send(fund, payout, iface(A.payout).encodeFunctionData('payETH', [payment]), 'payETH to 1 stealth address', amount);
const anns = (await req('eth_getLogs', [{ address: payout, fromBlock: '0x0', toBlock: 'latest', topics: [ANNOUNCEMENT_TOPIC] }])).map(decodeAnnouncement);
const mine = anns.filter((a) => isMine(a, keys.viewingKey, keys.spendingPubKey));
ok('recipient finds the payment with the viewing key', mine.length === 1);
const sk = stealthPrivateKey(keys.spendingKey, keys.viewingKey, mine[0].ephemeralPubKey);
ok('derived key controls the stealth address', addressOfKey(sk) === pay.stealthAddress);
const gasPrice = BigInt(await req('eth_gasPrice'));
const nonce = BigInt(await req('eth_getTransactionCount', [pay.stealthAddress, 'latest']));
const maxFee = gasPrice * 2n;
const sweep = Transaction.prepare({ to: fund, value: amount - 21000n * maxFee, nonce, chainId: BigInt(chainId), maxFeePerGas: maxFee, maxPriorityFeePerGas: 0n, gasLimit: 21000n });
const signed = sweep.signBy(sk);
const sweepHash = await req('eth_sendRawTransaction', [signed.toHex(true)]);
const sweepR = await req('eth_getTransactionReceipt', [sweepHash]);
ok('stealth key sweeps the reward to a fresh wallet', sweepR.status === '0x1');

// ---- withdraw: leave the group, tokens back ----
console.log('withdraw');
const lockId = 0;
ok('withdraw before unlock reverts', await reverts(holder, lock, iface(A.lock).encodeFunctionData('withdraw', [lockId, [[], []]])));
await warp(WEEK);
const sim = new Group(groupLeaves(await groupLogs(), groupId));
const siblings = [];
for (const id of ids) {
  const idx = sim.indexOf(id.commitment);
  siblings.push(sim.generateMerkleProof(idx).siblings);
  sim.removeMember(idx);
}
await send(holder, lock, iface(A.lock).encodeFunctionData('withdraw', [lockId, siblings]), 'withdraw (2 members leave)');
group = new Group(groupLeaves(await groupLogs(), groupId));
const [rootAfter] = await call(semaphore, A.semaphore, 'getMerkleTreeRoot', [groupId]);
ok('group after withdraw matches chain', group.root === rootAfter);
const [bal] = await call(token, A.token, 'balanceOf', [holder]);
ok('tokens returned', bal === 9n * UNIT);
const late = await generateProof(ids[0], group, 1n, 2n, DEPTH, ARTIFACTS).catch(() => null);
ok('a withdrawn identity can no longer prove membership', late === null);

console.log(`\nall ${checks.length} holder checks passed, ${gasTotal.toLocaleString()} gas in total`);
await closeZk();
process.exit(0);
