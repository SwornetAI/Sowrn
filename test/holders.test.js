import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Identity } from '@semaphore-protocol/identity';
import { Group } from '@semaphore-protocol/group';
import { generateProof } from '@semaphore-protocol/proof';
import { Holders, RewardBook, contributorId } from '../tools/holders.js';
import { closeZk } from '../tools/zk.js';
import { passScope, passMessage, utcDay, voteScope, voteCalldata, proposalMessage, SELECTORS, TOPICS, groupLeaves } from '../engine/holders.js';
import { generateKeys } from '../engine/stealth.js';

after(closeZk);
const ART = { wasm: 'web/zk/semaphore-20.wasm', zkey: 'web/zk/semaphore-20.zkey' };
const LOCK = '0x1111111111111111111111111111111111111111';
const SEM = '0x2222222222222222222222222222222222222222';
const VOTE = '0x3333333333333333333333333333333333333333';
const NOW = Date.UTC(2027, 0, 10, 12);
const cfg = {
  chainId: 4663,
  token: { address: '0x4444444444444444444444444444444444444444', symbol: 'SEED', decimals: 18 },
  lock: { address: LOCK, unit: '1', unitWhole: '1', minDuration: 1, maxDuration: 2 },
  semaphore: { address: SEM, groupId: 0 },
  canonVote: { address: VOTE, roundStart: Math.floor(NOW / 1000) - 8 * 86400, roundLength: 7 * 86400 },
  stealthPayout: { address: '0x5555555555555555555555555555555555555555' },
  fromBlock: 1,
  zk: { depth: 20 },
};

function setup(group, { simulateRevert = false } = {}) {
  const sent = [];
  const rpc = async (method, params) => {
    if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
    const { to, data } = params[0];
    if (to === SEM && data.startsWith(SELECTORS.getMerkleTreeRoot)) return `0x${group.root.toString(16).padStart(64, '0')}`;
    if (to === VOTE) { if (simulateRevert) throw new Error('execution reverted'); return '0x'; }
    throw new Error('unexpected call');
  };
  const relayer = { facilitator: '0x6666666666666666666666666666666666666666', relay: async (to, data) => { sent.push({ to, data }); return { success: true, transaction: '0xabc' }; } };
  return { rpc, relayer, sent };
}

test('holders: day pass binds one identity to one session', { timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'seed-holders-'));
  const ids = [new Identity('h1'), new Identity('h2')];
  const group = new Group(ids.map((i) => i.commitment));
  const { rpc, relayer } = setup(group);
  const h = new Holders({ root: dir, cfg, rpc, relayer, now: () => NOW });
  const s1 = 'a'.repeat(32), s2 = 'b'.repeat(32);
  const scope = passScope(cfg.chainId, LOCK, utcDay(NOW));
  const p1 = await generateProof(ids[0], group, passMessage(s1), scope, 20, ART);

  const ok = await h.pass(s1, p1);
  assert.equal(ok.ok, true);
  assert.equal(h.isHolder(contributorId(s1)), true);
  assert.equal(h.isHolder(contributorId(s2)), false);

  // The proof is bound to s1; it does not work for s2.
  assert.match((await h.pass(s2, p1)).error, /session/);
  // The same identity cannot back a second session today.
  const p1b = await generateProof(ids[0], group, passMessage(s2), scope, 20, ART);
  assert.match((await h.pass(s2, p1b)).error, /another session/);
  // A different identity can.
  const p2 = await generateProof(ids[1], group, passMessage(s2), scope, 20, ART);
  assert.equal((await h.pass(s2, p2)).ok, true);
  // Yesterday's scope is refused.
  const old = await generateProof(ids[1], group, passMessage(s2), passScope(cfg.chainId, LOCK, utcDay(NOW) - 1), 20, ART);
  assert.match((await h.pass(s2, old)).error, /today/);

  // A proof from a group the chain never had is refused.
  const fake = new Group([new Identity('outsider').commitment]);
  const pf = await generateProof(new Identity('outsider'), fake, passMessage(s1), scope, 20, ART);
  assert.match((await h.pass(s1, pf)).error, /group/);
  await rm(dir, { recursive: true, force: true });
});

test('holders: relay checks scope, message and proof before spending gas', { timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'seed-holders-'));
  const id = new Identity('voter');
  const group = new Group([id.commitment]);
  const { rpc, relayer, sent } = setup(group);
  const h = new Holders({ root: dir, cfg, rpc, relayer, now: () => NOW });
  const round = 1; // 8 days after start, 7-day rounds
  const pid = 123456789n;
  const proof = await generateProof(id, group, pid, voteScope(cfg.chainId, VOTE, 'vote', round), 20, ART);

  const r = await h.relay({ action: 'vote', proposalId: pid.toString(), proof });
  assert.equal(r.code, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data, voteCalldata(pid, proof));

  assert.equal((await h.relay({ action: 'vote', proposalId: '999', proof })).code, 400);
  const wrongRound = await generateProof(id, group, pid, voteScope(cfg.chainId, VOTE, 'vote', 0), 20, ART);
  assert.match((await h.relay({ action: 'vote', proposalId: pid.toString(), proof: wrongRound })).error, /round/);
  assert.equal((await h.relay({ action: 'propose', contentHash: `0x${'ab'.repeat(32)}`, uri: 'http://insecure', title: 't', proof })).code, 400);
  const tampered = { ...proof, points: [...proof.points] };
  tampered.points[0] = (BigInt(tampered.points[0]) + 1n).toString();
  assert.match((await h.relay({ action: 'vote', proposalId: pid.toString(), proof: tampered })).error, /invalid proof|field/);
  assert.equal(sent.length, 1, 'nothing else was relayed');

  // A proposal whose simulation reverts is not sent.
  const s = setup(group, { simulateRevert: true });
  const h2 = new Holders({ root: dir, cfg, rpc: s.rpc, relayer: s.relayer, now: () => NOW });
  const ch = `0x${'cd'.repeat(32)}`;
  const pp = await generateProof(id, group, proposalMessage(ch, 'https://example.org/x.txt', 'X'), voteScope(cfg.chainId, VOTE, 'propose', round), 20, ART);
  const rr = await h2.relay({ action: 'propose', contentHash: ch, uri: 'https://example.org/x.txt', title: 'X', proof: pp });
  assert.equal(rr.code, 400);
  assert.equal(s.sent.length, 0);
  await rm(dir, { recursive: true, force: true });
});

test('holders: reward meta-address is stored by contributor id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'seed-holders-'));
  const group = new Group([new Identity('x').commitment]);
  const { rpc } = setup(group);
  const h = new Holders({ root: dir, cfg, rpc, now: () => NOW });
  const book = new RewardBook(dir, () => NOW);
  const k = generateKeys();
  const s = 'c'.repeat(32);
  assert.match((await book.setRewardAddress(s, 'st:eth:0x12')).error, /meta-address/);
  assert.equal((await book.setRewardAddress(s, k.metaAddress)).ok, true);
  assert.equal(book.rewardAddress(s), k.metaAddress.toLowerCase());
  const saved = JSON.parse(await readFile(join(dir, 'data/rewards/meta.json'), 'utf8'));
  assert.equal(saved[contributorId(s)].metaAddress, k.metaAddress.toLowerCase());
  assert.equal((await h.relay({ action: 'vote' })).code, 503, 'no relayer configured');
  await rm(dir, { recursive: true, force: true });
});

test('holders: group replay stops at the root a round pinned', () => {
  const gid = 7n;
  const pad = (v) => BigInt(v).toString(16).padStart(64, '0');
  const g = new Group();
  const logs = [];
  const add = (block, commitment) => {
    g.addMember(commitment);
    logs.push({ blockNumber: `0x${block.toString(16)}`, logIndex: '0x0', topics: [TOPICS.MemberAdded, `0x${pad(gid)}`], data: `0x${pad(g.size - 1)}${pad(commitment)}${pad(g.root)}` });
    return g.root;
  };
  add(1, 11n);
  const pinned = add(2, 22n);
  add(3, 33n);
  // Logs can arrive in any order; replay sorts by block and log index.
  logs.reverse();
  assert.deepEqual(groupLeaves(logs, gid), [11n, 22n, 33n]);
  assert.deepEqual(groupLeaves(logs, gid, pinned), [11n, 22n]);
  assert.equal(new Group(groupLeaves(logs, gid, pinned)).root, pinned);
  assert.throws(() => groupLeaves(logs, gid, 123n), /no group change/);
  assert.deepEqual(groupLeaves(logs, gid + 1n), []);
});
