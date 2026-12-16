// Arena: "prompt golf", a points-only game refereed by Seed.
//
// Each round has a public target word. Players write a prompt that makes Seed
// say the target as early as possible in its continuation, without using the
// word in the prompt. Nobody can tune a prompt to the sampling seed, because:
//  1. During the commit window a player posts only
//     sha256(`seed-arena-v1|${round}|${prompt}|${salt}`). Commitments are
//     chained into a public root, so late entries cannot be slipped in.
//  2. The sampling seed is the first 4 bytes of the hash of the first block
//     whose timestamp is at or after the commit deadline: unknown to everyone
//     while commits are open.
//  3. In the reveal window the player reveals prompt and salt. Seed runs with
//     the manifest's sampling settings, that seed and 32 tokens. The result
//     comes with a receipt, so anyone can replay it in the Verify view.
// The AI's own play (the fixed prompt "The") sets the bar: a player who hits
// the target strictly earlier than that baseline "beats the AI".
// Points: beat the AI 3, other hit 1, best score of the round +5 (ties share
// it). A verified holder's points are doubled. Points only: no money moves.
//
// Rounds are fixed time slots: round n runs [n * roundMs, (n + 1) * roundMs).
// The target for a round comes from the seed block of the last recorded round
// (or a genesis constant), and each record stores that block, so the target
// chain can be checked from data/arena/rounds.jsonl alone. Open commits live
// in memory: a restart drops the current round's commitments.

import { readFile, writeFile, mkdir, appendFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { generate } from '../engine/model.js';
import { createReceipt, commitment as receiptCommitment } from '../engine/receipts.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
export const ARENA_VERSION = 'seed-arena-v1';
export const GENESIS = sha(`${ARENA_VERSION}|genesis`);
export const BASELINE_PROMPT = 'The';
export const POINTS = { beat: 3, hit: 1, best: 5 };
const MAX_TOKENS = 32;

/** Commitment a player posts for (round, prompt, salt). */
export const arenaCommitment = (round, prompt, salt) => sha(`${ARENA_VERSION}|${round}|${prompt}|${salt}`);

// Whole English words a target may be. BPE vocabularies also hold word pieces
// (' consid', ' appe') that can never appear as a whole word in an output, so
// targets are this list intersected with the model's vocab.
export const WORDS = new Set(('about after again against always another been before being between both call cannot case certain common consider could count country different does each either employ even every first form found from general good government great greater hand have himself however interest into itself kind know labour land less life like little long made make many might money more most much must nation natural nature necessary never number object only order other over part particular people person power present price produce proper public reason right same seem shall should small some species state still subject such than that their them themselves then there therefore these they things this those thou though time trade under upon value very well were what when where which whole will with without work world would years').split(' '));

/** Word-start tokens of the vocab that are whole words from WORDS, sorted, unique. */
export function targetWords(tokenizer) {
  const dec = new TextDecoder();
  const words = new Set();
  for (let id = 256; id < tokenizer.vocabSize; id++) {
    const m = /^ ([a-z]{4,})$/.exec(dec.decode(tokenizer.bytes[id]));
    if (m && WORDS.has(m[1])) words.add(m[1]);
  }
  return [...words].sort();
}

/** Target word for a round, from the previous recorded block hash (or GENESIS). */
export function targetFor(words, round, prevHash) {
  const h = sha(`${ARENA_VERSION}|target|${round}|${prevHash}`);
  return words[Number(BigInt(`0x${h}`) % BigInt(words.length))];
}

/** Sampling seed from a block hash: its first 4 bytes as uint32. */
export const seedFromHash = (hash) => parseInt(String(hash).replace(/^0x/, '').slice(0, 8), 16) >>> 0;

/** 0-based index of the first output word equal to the target, or null for a miss. */
export function scoreOutput(output, target) {
  const words = (output.match(/[A-Za-z]+/g) || []).map((w) => w.toLowerCase());
  const i = words.indexOf(target);
  return i < 0 ? null : i;
}

const usesWord = (prompt, target) => (prompt.match(/[A-Za-z]+/g) || []).some((w) => w.toLowerCase() === target);

export class Arena {
  /**
   * @param o.getSeed () => Promise<{ manifest, modelId, tokenizer, model }> (loaded model)
   * @param o.getBlockAfter (timestampSec) => Promise<{ number, hash, timestamp } | null>
   */
  constructor({ root = process.cwd(), dataDir = 'data', roundMs = 3_600_000, revealMs = 600_000, maxCommits = 500, getSeed, getBlockAfter, now = () => Date.now() } = {}) {
    if (!(revealMs > 0 && revealMs < roundMs)) throw new Error('arena: revealMs must be between 0 and roundMs');
    if (typeof getSeed !== 'function' || typeof getBlockAfter !== 'function') throw new Error('arena: getSeed and getBlockAfter are required');
    Object.assign(this, { roundMs, revealMs, maxCommits, getSeed, getBlockAfter, now });
    this.dir = (p) => new URL(`${dataDir}/arena/${p}`, pathToFileURL(`${root}/`));
    this.points = new Map(); // id -> points
    this.saving = Promise.resolve();
    this.ready = this.#init();
  }

  static contributorId(session) {
    if (typeof session !== 'string' || !/^[0-9a-f]{32}$/.test(session)) return null;
    return sha(Buffer.from(session, 'hex')).slice(0, 16);
  }

  async #init() {
    await mkdir(this.dir(''), { recursive: true });
    const pts = this.dir('points.json');
    if (existsSync(pts)) for (const [id, p] of Object.entries(JSON.parse(await readFile(pts, 'utf8')))) this.points.set(id, p);
    this.prev = { round: null, hash: GENESIS };
    const log = this.dir('rounds.jsonl');
    if (existsSync(log)) {
      const lines = (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean);
      if (lines.length) {
        const last = JSON.parse(lines[lines.length - 1]);
        this.prev = { round: last.round, hash: last.block.hash };
      }
    }
    this.loaded = await this.getSeed();
    this.words = targetWords(this.loaded.tokenizer);
    this.#open(Math.floor(this.now() / this.roundMs));
  }

  #open(n) {
    if (this.prev.round !== null && n <= this.prev.round) n = this.prev.round + 1;
    const start = n * this.roundMs;
    this.round = {
      n, start, commitEnd: start + this.roundMs - this.revealMs, end: start + this.roundMs,
      prevHash: this.prev.hash, target: targetFor(this.words, n, this.prev.hash),
      commits: new Map(), // id -> { commitment, holder, result }
      root: sha(`${ARENA_VERSION}|${n}|root`), block: null, seed: null, baseline: undefined,
    };
  }

  #phase(r = this.round) {
    const t = this.now();
    if (t < r.start) return 'waiting';
    if (t < r.commitEnd) return 'commit';
    if (t < r.end) return 'reveal';
    return 'settling';
  }

  #settings(seed) {
    const s = this.loaded.manifest.sampling;
    return { temperature: s.temperature, topP: s.topP, repPenalty: s.repPenalty, maxTokens: MAX_TOKENS, seed };
  }

  // A server runner generates off the main thread (run); a plain loaded model
  // (tests, tools) generates in place.
  async #play(prompt, seed) {
    const settings = this.#settings(seed);
    const { tokenizer, model, modelId, run } = this.loaded;
    const ids = run ? await run(tokenizer.encode(prompt), settings) : generate(model, tokenizer.encode(prompt), settings);
    return { output: tokenizer.decode(ids), settings, modelId };
  }

  /** Fetch the seed block once the commit window has closed. */
  // Concurrent callers (tick and reveals) share one fetch. The block, seed and
  // baseline appear together, so a reveal never sees a block without a baseline.
  #fetchSeed() {
    const r = this.round;
    if (r.block || this.now() < r.commitEnd) return Promise.resolve();
    if (!r.seeding) r.seeding = this.#learnSeed(r).finally(() => { r.seeding = null; });
    return r.seeding;
  }

  async #learnSeed(r) {
    const b = await this.getBlockAfter(Math.ceil(r.commitEnd / 1000)).catch(() => null);
    if (!b || !/^0x[0-9a-fA-F]{64}$/.test(b.hash) || b.timestamp < Math.ceil(r.commitEnd / 1000) || r !== this.round || r.block) return;
    const block = { number: b.number, hash: b.hash.toLowerCase(), timestamp: b.timestamp };
    const seed = seedFromHash(block.hash);
    const base = await this.#play(BASELINE_PROMPT, seed).catch(() => null);
    if (!base || r.block) return; // busy or failed: the next tick tries again
    r.seed = seed;
    r.baseline = { prompt: BASELINE_PROMPT, output: base.output, score: scoreOutput(base.output, r.target) };
    r.block = block;
  }

  /** Advance phases: learn the seed after the commit window, settle after the reveal window. */
  async tick() {
    await this.ready;
    await this.#fetchSeed();
    const r = this.round;
    if (this.now() < r.end || !r.block) return;
    await this.#settle(r);
    this.#open(Math.floor(this.now() / this.roundMs));
  }

  async #settle(r) {
    const revealed = [...r.commits.entries()].filter(([, c]) => c.result);
    const hits = revealed.filter(([, c]) => c.result.score !== null);
    const best = hits.length ? Math.min(...hits.map(([, c]) => c.result.score)) : null;
    const results = [];
    for (const [id, c] of revealed) {
      const { score, beatAI, receiptCommitment: rc } = c.result;
      let pts = 0;
      if (score !== null) pts += beatAI ? POINTS.beat : POINTS.hit;
      if (score !== null && score === best) pts += POINTS.best;
      if (c.holder) pts *= 2;
      if (pts) this.points.set(id, (this.points.get(id) || 0) + pts);
      results.push({ id, score, beatAI, points: pts, holder: c.holder, receiptCommitment: rc });
    }
    results.sort((a, b) => (a.score ?? Infinity) - (b.score ?? Infinity) || (a.id < b.id ? -1 : 1));
    const rec = {
      round: r.n, target: r.target, prevHash: r.prevHash, block: r.block, seed: r.seed,
      commits: r.commits.size, commitRoot: r.root, baseline: r.baseline, results,
    };
    this.prev = { round: r.n, hash: r.block.hash };
    this.lastSettled = rec;
    await appendFile(this.dir('rounds.jsonl'), `${JSON.stringify(rec)}\n`);
    await this.#savePoints();
  }

  #savePoints() {
    this.saving = this.saving.then(async () => {
      const tmp = this.dir('points.json.tmp');
      await writeFile(tmp, JSON.stringify(Object.fromEntries(this.points)));
      await rename(tmp, this.dir('points.json'));
    }).catch(() => {});
    return this.saving;
  }

  /** Public round info; `you` only when a valid session is given. */
  state(session) {
    const r = this.round;
    if (!r) return { ready: false };
    const id = Arena.contributorId(session);
    const mine = id && r.commits.get(id);
    const board = [...this.points.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 10).map(([cid, points]) => ({ id: cid, points }));
    return {
      ready: true, version: ARENA_VERSION, round: r.n, phase: this.#phase(), target: r.target, prevHash: r.prevHash,
      startsAt: r.start, commitEndsAt: r.commitEnd, endsAt: r.end, maxTokens: MAX_TOKENS,
      commits: r.commits.size, maxCommits: this.maxCommits, commitRoot: r.root,
      block: r.block, seed: r.seed, baseline: r.baseline ? { prompt: r.baseline.prompt, score: r.baseline.score } : null,
      leaderboard: board, last: this.lastSettled ? { round: this.lastSettled.round, target: this.lastSettled.target, results: this.lastSettled.results.slice(0, 10) } : null,
      you: id ? { id, points: this.points.get(id) || 0, committed: Boolean(mine), result: mine?.result ? { score: mine.result.score, beatAI: mine.result.beatAI } : null } : null,
    };
  }

  /** Post a commitment during the commit window. */
  commit(session, commitment, { holder = false } = {}) {
    const r = this.round;
    if (!r) return { error: 'Arena is starting.' };
    const id = Arena.contributorId(session);
    if (!id) return { error: 'Invalid session.' };
    if (typeof commitment !== 'string' || !/^[0-9a-f]{64}$/.test(commitment)) return { error: 'Commitment must be 64 lowercase hex characters.' };
    if (this.#phase() !== 'commit') return { error: 'The commit window is closed.' };
    if (r.commits.has(id)) return { error: 'You already committed this round.' };
    if (r.commits.size >= this.maxCommits) return { error: 'This round is full.' };
    r.commits.set(id, { commitment, holder: holder === true, result: null });
    r.root = sha(`${r.root}|${commitment}`);
    return { ok: true, round: r.n, commitRoot: r.root, index: r.commits.size - 1 };
  }

  /** Reveal prompt and salt during the reveal window; Seed plays it. */
  async reveal(session, { prompt, salt } = {}, { holder = false } = {}) {
    await this.ready;
    const r = this.round;
    const id = Arena.contributorId(session);
    if (!id) return { error: 'Invalid session.' };
    if (typeof prompt !== 'string' || prompt.length < 1 || prompt.length > 280) return { error: 'Prompt must be 1-280 characters.' };
    if (typeof salt !== 'string' || salt.length < 1 || salt.length > 64) return { error: 'Salt must be 1-64 characters.' };
    const c = r.commits.get(id);
    if (!c) return { error: 'No commitment from you this round.' };
    if (c.result) return { error: 'Already revealed.' };
    if (this.#phase() !== 'reveal') return { error: this.now() < r.commitEnd ? 'Reveals open when the commit window closes.' : 'The reveal window is closed.' };
    await this.#fetchSeed();
    if (!r.block) return { error: 'The seed block is not known yet; try again shortly.' };
    if (arenaCommitment(r.n, prompt, salt) !== c.commitment) return { error: 'Prompt and salt do not match your commitment.' };
    if (usesWord(prompt, r.target)) return { error: 'The prompt may not contain the target word.' };
    if (c.playing) return { error: 'Your reveal is already being played.' };
    c.playing = true;
    let play;
    try { play = await this.#play(prompt, r.seed); } catch (e) { return { error: e.code === 503 ? e.message : 'Swornet could not play this prompt; try again.' }; } finally { c.playing = false; }
    if (r !== this.round || c.result) return { error: 'The round ended before your prompt was played.' };
    const receipt = createReceipt({ modelId: play.modelId, prompt, settings: play.settings, output: play.output });
    const score = scoreOutput(play.output, r.target);
    const beatAI = score !== null && (r.baseline.score === null || score < r.baseline.score);
    if (holder === true) c.holder = true;
    c.result = { score, beatAI, receiptCommitment: receiptCommitment(receipt) };
    return { round: r.n, target: r.target, score, beatAI, baseline: r.baseline.score, output: play.output, receipt, commitment: c.result.receiptCommitment };
  }

  async close() {
    await this.saving;
  }
}
