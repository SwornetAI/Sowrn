// Arena "prompt golf" on a fake clock and a fake chain, with the real model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadModel } from '../engine/loader.js';
import { generate } from '../engine/model.js';
import { replay } from '../engine/receipts.js';
import { Arena, arenaCommitment, targetWords, targetFor, scoreOutput, GENESIS, BASELINE_PROMPT, POINTS } from '../tools/arena.js';

const idx = JSON.parse(await readFile('dist/models/index.json', 'utf8'));
const loaded = await loadModel({ get: async (p) => new Uint8Array(await readFile(join('dist', p))) }, idx.models[idx.latest].path);
const getSeed = async () => loaded;

const ROUND = 3_600_000, REVEAL = 600_000;
const BLOCK_HASH = `0x${'ab12cd34'.repeat(8)}`;
const SEED = 0xab12cd34;
const PROMPTS = ['Once upon a time', 'He said that', 'In the morning', 'She looked at the', 'It was a', 'They went to the', 'I have never', 'And then the', 'There was a', 'We shall'];

// Outputs at the fixed seed, and a round whose target one prompt hits.
const s = loaded.manifest.sampling;
const settings = { temperature: s.temperature, topP: s.topP, repPenalty: s.repPenalty, maxTokens: 32, seed: SEED };
const play = (p) => loaded.tokenizer.decode(generate(loaded.model, loaded.tokenizer.encode(p), settings));
const outputs = new Map(PROMPTS.map((p) => [p, play(p)]));
const words = targetWords(loaded.tokenizer);
const baselineOut = play(BASELINE_PROMPT);
let pick = null;
for (let n = 1000; n < 200000 && !pick; n++) {
  const t = targetFor(words, n, GENESIS);
  for (const p of PROMPTS) {
    if (p.toLowerCase().split(/[^a-z]+/).includes(t)) continue;
    const score = scoreOutput(outputs.get(p), t);
    if (score !== null) { pick = { n, target: t, prompt: p, score }; break; }
  }
}

function setup(root, n = pick.n) {
  const clock = { t: n * ROUND + 1000 };
  const blocks = [];
  const arena = new Arena({
    root, roundMs: ROUND, revealMs: REVEAL, maxCommits: 3, getSeed, now: () => clock.t,
    getBlockAfter: async (ts) => { blocks.push(ts); return { number: 123, hash: BLOCK_HASH, timestamp: ts + 1 }; },
  });
  return { arena, clock, blocks };
}
const session = () => randomBytes(16).toString('hex');
const sandbox = () => mkdtemp(join(tmpdir(), 'seed-arena-'));

test('Arena: a findable round exists for the fixture', () => {
  assert.ok(pick, 'some prompt hits some target');
  assert.ok(words.length > 100);
  assert.ok(!words.includes("consid") && words.includes("people"), "word pieces are excluded");
  assert.ok(words.every((w) => /^[a-z]{4,}$/.test(w)));
});

test('Arena: commit, reveal, settle, points and holder multiplier', async () => {
  const root = await sandbox();
  const { arena, clock, blocks } = setup(root);
  await arena.ready;
  const st = arena.state();
  assert.equal(st.round, pick.n);
  assert.equal(st.phase, 'commit');
  assert.equal(st.target, pick.target);

  const A = session(), B = session(), C = session(), D = session();
  const saltA = 'a1', saltB = 'b2', saltC = 'c3';
  assert.equal(arena.commit(A, arenaCommitment(pick.n, pick.prompt, saltA)).ok, true);
  assert.match(arena.commit(A, arenaCommitment(pick.n, pick.prompt, 'x')).error, /already committed/);
  assert.equal(arena.commit(B, arenaCommitment(pick.n, pick.prompt, saltB), { holder: true }).ok, true);
  assert.equal(arena.commit(C, arenaCommitment(pick.n, 'Nothing to see', saltC)).ok, true);
  assert.match(arena.commit(D, arenaCommitment(pick.n, 'x', 'y')).error, /full/);
  assert.match(arena.commit(D, 'nothex').error, /64 lowercase hex/);
  assert.equal(arena.state().commits, 3);

  // Reveal before the commit window closes: refused, and no block is fetched.
  assert.match((await arena.reveal(A, { prompt: pick.prompt, salt: saltA })).error, /commit window closes/);
  await arena.tick();
  assert.equal(blocks.length, 0);

  clock.t = pick.n * ROUND + (ROUND - REVEAL) + 5;
  assert.match(arena.commit(D, arenaCommitment(pick.n, 'late', 'z')).error, /closed/);
  assert.match((await arena.reveal(A, { prompt: pick.prompt, salt: 'wrong' })).error, /do not match/);
  const ra = await arena.reveal(A, { prompt: pick.prompt, salt: saltA });
  assert.equal(blocks[0], Math.ceil((pick.n * ROUND + ROUND - REVEAL) / 1000));
  assert.equal(ra.score, pick.score);
  assert.equal(ra.output, outputs.get(pick.prompt));
  assert.equal(arena.state().seed, SEED);
  assert.ok(replay(loaded, ra.receipt).matches, 'receipt replays');
  assert.match((await arena.reveal(A, { prompt: pick.prompt, salt: saltA })).error, /Already revealed/);
  const rb = await arena.reveal(B, { prompt: pick.prompt, salt: saltB });
  assert.equal(rb.score, ra.score);
  await arena.reveal(C, { prompt: 'Nothing to see', salt: saltC });

  const base = scoreOutput(baselineOut, pick.target);
  assert.equal(ra.baseline, base);
  const beat = base === null || pick.score < base;
  assert.equal(ra.beatAI, beat);

  clock.t = (pick.n + 1) * ROUND + 10;
  await arena.tick();
  const expectA = (beat ? POINTS.beat : POINTS.hit) + POINTS.best;
  const idA = Arena.contributorId(A), idB = Arena.contributorId(B), idC = Arena.contributorId(C);
  const after = arena.state(A);
  assert.equal(after.round, pick.n + 1);
  assert.equal(after.you.points, expectA);
  assert.equal(arena.points.get(idB), expectA * 2, 'holder points doubled');
  const cScore = scoreOutput(play('Nothing to see'), pick.target);
  assert.equal(arena.points.get(idC) || 0, cScore === null ? 0 : (cScore === pick.score ? POINTS.best : 0) + ((base === null || cScore < base) ? POINTS.beat : POINTS.hit));

  const rec = JSON.parse((await readFile(join(root, 'data/arena/rounds.jsonl'), 'utf8')).trim());
  assert.equal(rec.round, pick.n);
  assert.equal(rec.block.hash, BLOCK_HASH);
  assert.equal(rec.seed, SEED);
  assert.equal(rec.prevHash, GENESIS);
  assert.equal(rec.results.length, 3);
  assert.equal(after.prevHash, BLOCK_HASH);
  assert.equal(after.target, targetFor(words, pick.n + 1, BLOCK_HASH));
  await arena.close();
  const saved = JSON.parse(await readFile(join(root, 'data/arena/points.json'), 'utf8'));
  assert.equal(saved[idA], expectA);

  // A restart continues the target chain from rounds.jsonl.
  const again = setup(root, pick.n + 1);
  await again.arena.ready;
  assert.equal(again.arena.state().target, after.target);
  assert.equal(again.arena.points.get(idA), expectA);
  await rm(root, { recursive: true, force: true });
});

test('Arena: same inputs give the same target and scores', async () => {
  const results = [];
  for (let i = 0; i < 2; i++) {
    const root = await sandbox();
    const { arena, clock } = setup(root);
    await arena.ready;
    const A = session();
    arena.commit(A, arenaCommitment(pick.n, pick.prompt, 's'));
    clock.t = pick.n * ROUND + (ROUND - REVEAL) + 5;
    const r = await arena.reveal(A, { prompt: pick.prompt, salt: 's' });
    results.push({ target: r.target, score: r.score, output: r.output, baseline: r.baseline });
    await rm(root, { recursive: true, force: true });
  }
  assert.deepEqual(results[0], results[1]);
});

test('Arena: prompt with the target word, bad input and reveals after the window are refused', async () => {
  const root = await sandbox();
  const { arena, clock } = setup(root);
  await arena.ready;
  const A = session(), B = session();
  const cheat = `say ${pick.target}`;
  arena.commit(A, arenaCommitment(pick.n, cheat, 's'));
  arena.commit(B, arenaCommitment(pick.n, pick.prompt, 's'));
  assert.match(arena.commit('nope', 'a'.repeat(64)).error, /Invalid session/);
  clock.t = pick.n * ROUND + (ROUND - REVEAL) + 5;
  assert.match((await arena.reveal(A, { prompt: cheat, salt: 's' })).error, /target word/);
  assert.match((await arena.reveal(A, { prompt: '', salt: 's' })).error, /1-280/);
  assert.match((await arena.reveal(A, { prompt: 'x', salt: 's'.repeat(65) })).error, /1-64/);
  clock.t = (pick.n + 1) * ROUND + 1;
  assert.match((await arena.reveal(B, { prompt: pick.prompt, salt: 's' })).error, /closed/);
  await rm(root, { recursive: true, force: true });
});

test('Arena: no reveal while the seed block is unknown', async () => {
  const root = await sandbox();
  const clock = { t: pick.n * ROUND + 1000 };
  let block = null;
  const arena = new Arena({ root, roundMs: ROUND, revealMs: REVEAL, getSeed, now: () => clock.t, getBlockAfter: async () => block });
  await arena.ready;
  const A = session();
  arena.commit(A, arenaCommitment(pick.n, pick.prompt, 's'));
  clock.t = pick.n * ROUND + (ROUND - REVEAL) + 5;
  assert.match((await arena.reveal(A, { prompt: pick.prompt, salt: 's' })).error, /seed block is not known/);
  block = { number: 1, hash: BLOCK_HASH, timestamp: Math.ceil((pick.n * ROUND + ROUND - REVEAL) / 1000) };
  assert.equal((await arena.reveal(A, { prompt: pick.prompt, salt: 's' })).score, pick.score);
  await rm(root, { recursive: true, force: true });
});
