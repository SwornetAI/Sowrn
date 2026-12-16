// Holder layer on the server. Off until dist/holders.json exists, which the
// holder deploy script writes once the Seed token has launched.
//
// - Holder pass: a session proves "I am one of the lockers" with a Semaphore
//   proof bound to the session and the UTC day. The server learns nothing
//   about which wallet; one identity can back one session per day.
// - Relay: holders' anonymous proposals and votes are submitted from the
//   server's hot wallet, so no holder wallet ever appears next to a vote.
//   Proofs are checked off-chain and simulated before any gas is spent.
// - Reward addresses (RewardBook, on before the token too): a contributor registers a stealth meta-address, the
//   only thing payouts need. It is stored against the contributor id (a hash
//   of the session), never against an IP or wallet.

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { verifyProof, checkShape } from './zk.js';
import { voteScope, proposalMessage, proposalId, passScope, passMessage, utcDay, roundAt, proposeCalldata, voteCalldata, SELECTORS } from '../engine/holders.js';
import { parseMetaAddress } from '../engine/stealth.js';

const ROOT_TTL_MS = 60 * 60 * 1000; // Semaphore's default root validity
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
// Same id as Grow and Arena: sha256 of the 16 session bytes, first 16 hex.
export const validSession = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
export const contributorId = (session) => createHash('sha256').update(Buffer.from(session, 'hex')).digest('hex').slice(0, 16);

export async function loadHoldersConfig(root) {
  const p = `${root}/dist/holders.json`;
  if (!existsSync(p)) return null;
  const c = JSON.parse(await readFile(p, 'utf8'));
  return c?.token?.address ? c : null;
}

export class Holders {
  /**
   * @param cfg dist/holders.json
   * @param rpc (method, params) => Promise
   * @param relayer object with relay(to, data) and facilitator address, or null
   */
  constructor({ root, cfg, rpc, relayer = null, now = () => Date.now() }) {
    Object.assign(this, { root, cfg, rpc, relayer, now });
    this.roots = new Map(); // root -> first seen ms
    this.passes = new Map(); // contributor id -> utc day
    this.nullifiers = new Map(); // `${day}:${nullifier}` -> contributor id
  }

  publicConfig() {
    const c = this.cfg;
    return {
      enabled: true,
      chainId: c.chainId,
      token: c.token,
      lock: c.lock,
      semaphore: c.semaphore,
      canonVote: c.canonVote,
      stealthPayout: c.stealthPayout,
      fromBlock: c.fromBlock,
      zk: c.zk,
      round: roundAt(c.canonVote.roundStart, c.canonVote.roundLength, Math.floor(this.now() / 1000)),
      relay: Boolean(this.relayer),
    };
  }

  async #currentRoot() {
    const out = await this.rpc('eth_call', [{ to: this.cfg.semaphore.address, data: `${SELECTORS.getMerkleTreeRoot}${word(this.cfg.semaphore.groupId)}` }, 'latest']);
    const r = BigInt(out).toString();
    if (!this.roots.has(r)) this.roots.set(r, this.now());
    return r;
  }

  /** A proof's root must be the live group root or one seen in the last hour. */
  async rootOk(root) {
    const t = this.now();
    for (const [r, at] of this.roots) if (t - at > ROOT_TTL_MS) this.roots.delete(r);
    if (this.roots.has(root)) return true;
    return (await this.#currentRoot()) === root;
  }

  isHolder(id) {
    return this.passes.get(id) === utcDay(this.now());
  }

  /** Check a day pass for a session. */
  async pass(session, proof) {
    if (!validSession(session)) return { error: 'session must be 32 hex characters' };
    const shape = checkShape(proof);
    if (shape) return { error: shape };
    const day = utcDay(this.now());
    if (BigInt(proof.scope) !== passScope(this.cfg.chainId, this.cfg.lock.address, day)) return { error: 'proof is not for today\'s pass' };
    if (BigInt(proof.message) !== passMessage(session)) return { error: 'proof is not bound to this session' };
    const id = contributorId(session);
    const nk = `${day}:${proof.nullifier}`;
    const owner = this.nullifiers.get(nk);
    if (owner && owner !== id) return { error: 'this identity already backs another session today' };
    if (!(await this.rootOk(proof.merkleTreeRoot))) return { error: 'proof is for an old or unknown holder group' };
    if (!(await verifyProof(proof))) return { error: 'invalid proof' };
    // Check again: another request with the same nullifier may have finished
    // while this one was verifying. Nothing below awaits.
    const taken = this.nullifiers.get(nk);
    if (taken && taken !== id) return { error: 'this identity already backs another session today' };
    // Forget yesterday.
    for (const k of this.nullifiers.keys()) if (!k.startsWith(`${day}:`)) this.nullifiers.delete(k);
    for (const [k, d] of this.passes) if (d !== day) this.passes.delete(k);
    this.nullifiers.set(nk, id);
    this.passes.set(id, day);
    return { ok: true, id, day, until: (day + 1) * 86400000 };
  }

  /** Validate, simulate and relay a proposal or vote. */
  async relay(body) {
    if (!this.relayer) return { code: 503, error: 'Relaying is not enabled on this server.' };
    const { action, proof } = body || {};
    const shape = checkShape(proof);
    if (shape) return { code: 400, error: shape };
    const c = this.cfg.canonVote;
    const round = roundAt(c.roundStart, c.roundLength, Math.floor(this.now() / 1000));
    if (round < 0) return { code: 400, error: 'voting has not started' };
    let data;
    if (action === 'propose') {
      const { contentHash, uri, title } = body;
      if (!/^0x[0-9a-fA-F]{64}$/.test(contentHash || '')) return { code: 400, error: 'contentHash must be 0x + 64 hex' };
      if (typeof uri !== 'string' || !/^(https|ipfs|ar):\/\/\S{3,250}$/.test(uri)) return { code: 400, error: 'uri must be https://, ipfs:// or ar://' };
      if (typeof title !== 'string' || !title.trim() || new TextEncoder().encode(title).length > 120) return { code: 400, error: 'title must be 1-120 bytes' };
      if (BigInt(proof.scope) !== voteScope(this.cfg.chainId, c.address, 'propose', round)) return { code: 400, error: 'proof is not for this round\'s proposals' };
      if (BigInt(proof.message) !== proposalMessage(contentHash, uri, title)) return { code: 400, error: 'proof does not match this proposal' };
      data = proposeCalldata(contentHash, uri, title, proof);
    } else if (action === 'vote') {
      const id = String(body.proposalId || '');
      if (!/^[0-9]{1,78}$/.test(id)) return { code: 400, error: 'proposalId must be a decimal string' };
      if (BigInt(proof.scope) !== voteScope(this.cfg.chainId, c.address, 'vote', round)) return { code: 400, error: 'proof is not for this round\'s vote' };
      if (BigInt(proof.message) !== BigInt(id)) return { code: 400, error: 'proof does not match this proposal' };
      data = voteCalldata(BigInt(id), proof);
    } else {
      return { code: 400, error: 'action must be propose or vote' };
    }
    // No root check here: CanonVote pins one root per round, which may be older
    // than the server's window. The simulation below applies the contract's rule.
    if (!(await verifyProof(proof))) return { code: 400, error: 'invalid proof' };
    try {
      await this.rpc('eth_call', [{ from: this.relayer.facilitator, to: c.address, data }, 'latest']);
    } catch {
      return { code: 400, error: 'the contract would reject this: already used, wrong round group or closed ballot' };
    }
    const r = await this.relayer.relay(c.address, data);
    if (!r.success) return { code: 502, error: `relay failed: ${r.reason}`, transaction: r.transaction };
    return { code: 200, transaction: r.transaction, ...(action === 'propose' ? { proposalId: proposalId(round + 1, body.contentHash, body.uri, body.title).toString(), ballot: round + 1 } : { round }) };
  }
}

/** Stealth meta-addresses for Grow and Arena rewards, by contributor id. */
export class RewardBook {
  static MAX_ENTRIES = 50_000;

  constructor(root, now = () => Date.now()) {
    this.root = root;
    this.now = now;
    this.metaFile = `${root}/data/rewards/meta.json`;
    this.meta = {};
    this.writing = Promise.resolve();
    this.ready = (async () => {
      if (existsSync(this.metaFile)) this.meta = JSON.parse(await readFile(this.metaFile, 'utf8'));
    })();
  }

  /** Store a stealth meta-address for a contributor's rewards. */
  async setRewardAddress(session, metaAddress) {
    await this.ready;
    if (!validSession(session)) return { error: 'session must be 32 hex characters' };
    try { parseMetaAddress(metaAddress); } catch (e) { return { error: e.message }; }
    const id = contributorId(session);
    if (!(id in this.meta) && Object.keys(this.meta).length >= RewardBook.MAX_ENTRIES) return { error: 'The reward address book is full.' };
    this.meta[id] = { metaAddress: metaAddress.trim().toLowerCase(), at: new Date(this.now()).toISOString() };
    const snapshot = JSON.stringify(this.meta, null, 2);
    this.writing = this.writing.catch(() => {}).then(async () => {
      await mkdir(`${this.root}/data/rewards`, { recursive: true });
      await writeFile(`${this.metaFile}.tmp`, snapshot);
      await rename(`${this.metaFile}.tmp`, this.metaFile);
    });
    await this.writing;
    return { ok: true, id };
  }

  rewardAddress(session) {
    if (!validSession(session)) return null;
    return this.meta[contributorId(session)]?.metaAddress || null;
  }

  all() {
    return { ...this.meta };
  }
}
