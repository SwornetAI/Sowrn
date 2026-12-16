// Grow: train Seed with many browsers, deterministically.
//
// One step has BATCH slots; slot s is the sequence at batchOffsets(step)[s].
//  1. A contributor leases a slot as PRIMARY, computes its gradient and
//     uploads the bytes. The server checks the bytes hash to the claim.
//  2. A different contributor leases the same slot as VERIFIER and reports
//     only the hash. Equal hashes accept the slot; both earn a point.
//  3. The server secretly recomputes a random share of accepted slots
//     (SPOT_RATE) and every disputed slot. A wrong hash bans its session.
//  4. When every slot is accepted and checked, gradients are summed in slot
//     order and AdamW runs: the same arithmetic as train/train.js, so the
//     result is bit-identical to training on one machine.
// Checkpoints use train.js's format, so train/pack.js packs Grow's output.

import { readFile, writeFile, mkdir, appendFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash, randomInt } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { AdamW, decayMask } from '../engine/train-core.js';
import { DEFAULT_CONFIG } from '../engine/model.js';
import { batchOffsets } from '../train/train.js';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const bytesOf = (f32) => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);

export class Grow {
  constructor({ root = process.cwd(), dataDir = 'data', batch = 32, lr = 3e-4, spotRate = 1 / 8, leaseMs = 120000, ckptEvery = 10, keepCkpts = 3, keepParamsEvery = 100, evalEvery = 10, evalSeqs = 16, maxSteps = Infinity, pointsFor = () => 1 } = {}) {
    // pointsFor(contributorId): points per accepted slot (the server gives holders 2).
    Object.assign(this, { root, batch, lr, spotRate, leaseMs, ckptEvery, keepCkpts, keepParamsEvery, evalEvery, evalSeqs, maxSteps, pointsFor });
    this.dir = (p) => new URL(`${dataDir}/${p}`, pathToFileURL(`${root}/`));
    this.ckptDir = this.dir('ckpt/');
    this.contributors = new Map(); // id -> { points, slots, banned }
    this.history = [];
    this.pendingChecks = 0;
    this.ready = this.#init();
  }

  async #init() {
    const raw = await readFile(this.dir('tokens.bin'));
    this.tokens = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
    const meta = JSON.parse(await readFile(new URL('latest.json', this.ckptDir), 'utf8'));
    this.cfg = { ...DEFAULT_CONFIG, ...meta.cfg };
    const T = this.cfg.ctx;
    this.valStart = Math.floor(this.tokens.length * 0.98);
    this.trainMax = this.valStart - T - 1;
    this.valOffsets = Array.from({ length: this.evalSeqs }, (_, i) => this.valStart + Math.floor((i * (this.tokens.length - this.valStart - T - 1)) / this.evalSeqs));

    const buf = await readFile(new URL(`step-${meta.step}.bin`, this.ckptDir));
    const f = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
    const N = f.length / 3;
    this.params = new Float32Array(N);
    for (let i = 0; i < N; i++) this.params[i] = f[i];
    if (sha(bytesOf(this.params)) !== meta.paramsSha256) throw new Error('checkpoint hash mismatch');
    this.opt = new AdamW(N, { lr: this.lr });
    this.opt.m.set(f.subarray(N, 2 * N));
    this.opt.v.set(f.subarray(2 * N, 3 * N));
    Object.assign(this.opt, { t: meta.t, b1t: meta.b1t, b2t: meta.b2t });
    this.mask = decayMask(this.cfg);
    this.step = meta.step;
    this.startStep = meta.step;

    const pts = this.dir('grow/contributors.json');
    if (existsSync(pts)) for (const [id, c] of Object.entries(JSON.parse(await readFile(pts, 'utf8')))) this.contributors.set(id, c);
    this.worker = new Worker(new URL('./grow-check.js', import.meta.url));
    this.checkId = 0;
    this.checks = new Map();
    this.worker.on('message', (m) => { this.checks.get(m.id)?.(m); this.checks.delete(m.id); });
    this.worker.unref();
    this.#newRound();
  }

  #check(msg, transfer = []) {
    return new Promise((resolve) => {
      const id = ++this.checkId;
      this.checks.set(id, resolve);
      this.worker.postMessage({ ...msg, id }, transfer);
    });
  }

  #newRound() {
    this.paramsBytes = Buffer.from(bytesOf(this.params)); // copy: download body for this step
    this.paramsSha = sha(this.paramsBytes);
    const offsets = batchOffsets(this.step, this.batch, this.trainMax);
    this.round = {
      step: this.step,
      offsets,
      slots: offsets.map(() => ({ primary: null, verifier: null, accepted: false, checking: false, leases: new Map() })),
    };
    const copy = new Float32Array(this.params);
    this.#check({ type: 'params', step: this.step, cfg: this.cfg, params: copy }, [copy.buffer]);
  }

  static contributorId(session) {
    if (typeof session !== 'string' || !/^[0-9a-f]{32}$/.test(session)) return null;
    return sha(Buffer.from(session, 'hex')).slice(0, 16);
  }

  #who(id) {
    if (!this.contributors.has(id)) this.contributors.set(id, { points: 0, slots: 0, banned: false });
    return this.contributors.get(id);
  }

  // Writes are chained so two saves never race on the temp file.
  #saveContributors() {
    this.saving = (this.saving || Promise.resolve()).then(async () => {
      await mkdir(this.dir('grow/'), { recursive: true });
      const tmp = this.dir('grow/contributors.json.tmp');
      await writeFile(tmp, JSON.stringify(Object.fromEntries(this.contributors)));
      await rename(tmp, this.dir('grow/contributors.json'));
    }).catch(() => {});
    return this.saving;
  }

  sequence(slot) {
    const o = this.round.offsets[slot];
    return this.tokens.subarray(o, o + this.cfg.ctx + 1);
  }

  /**
   * Lease one unit of work to a contributor, or ask it to wait.
   * `net` names the caller's network (IP or IPv6 /64): a verifier never checks
   * a primary from the same network, so one machine cannot vouch for itself.
   */
  job(session, net = null) {
    const id = Grow.contributorId(session);
    if (!id) return { error: 'bad session', code: 400 };
    // Look up without creating: a record is made only when a result is accepted.
    if (this.contributors.get(id)?.banned) return { error: 'This session was banned for a wrong result.', code: 403 };
    if (this.step >= this.maxSteps) return { wait: true, reason: 'Grow has reached its step limit.' };
    const now = Date.now();
    const r = this.round;
    const live = (s) => [...s.leases.entries()].filter(([, l]) => l.until > now);
    let pick = null;
    // Keep a contributor on the lease it already holds, without extending it,
    // so polling cannot hold a slot forever.
    r.slots.forEach((s, slot) => { const l = s.leases.get(id); if (!pick && l && l.until > now) pick = { slot, role: l.role, held: true }; });
    if (!pick) {
      for (let slot = 0; slot < r.slots.length && !pick; slot++) {
        const s = r.slots[slot];
        if (!s.primary && !live(s).some(([, l]) => l.role === 'primary')) pick = { slot, role: 'primary' };
      }
    }
    if (!pick) {
      for (let slot = 0; slot < r.slots.length && !pick; slot++) {
        const s = r.slots[slot];
        const sameNet = net !== null && s.primary?.net === net;
        if (s.primary && !s.accepted && !s.verifier && !s.checking && s.primary.id !== id && !sameNet && !live(s).some(([, l]) => l.role === 'verifier')) pick = { slot, role: 'verifier' };
      }
    }
    if (!pick) return { wait: true, reason: 'Every slot of this step is taken. Try again in a few seconds.' };
    if (!pick.held) r.slots[pick.slot].leases.set(id, { role: pick.role, until: now + this.leaseMs, net });
    return {
      step: r.step, slot: pick.slot, role: pick.role, paramsSha256: this.paramsSha,
      scale: 1 / (this.batch * this.cfg.ctx), cfg: this.cfg, tokens: Array.from(this.sequence(pick.slot)),
    };
  }

  /** True when this session holds a lease on the slot, so its body is worth reading. */
  hasLease(session, step, slot) {
    const id = Grow.contributorId(session);
    const s = id && step === this.round.step ? this.round.slots[slot] : null;
    const l = s?.leases.get(id);
    return Boolean(l);
  }

  /** Accept a result. `body` holds the gradient bytes for a primary, nothing for a verifier. */
  async submit(session, { step, slot, sha256, loss }, body) {
    const id = Grow.contributorId(session);
    if (!id) return { error: 'bad session', code: 400 };
    const who = this.#who(id);
    if (who.banned) return { error: 'banned', code: 403 };
    const r = this.round;
    if (step !== r.step || !(slot >= 0 && slot < r.slots.length)) return { error: 'stale job', code: 409 };
    const s = r.slots[slot];
    const lease = s.leases.get(id);
    if (!lease) return { error: 'no lease for this slot', code: 409 };
    s.leases.delete(id);
    if (!/^[0-9a-f]{64}$/.test(sha256 || '') || !Number.isFinite(loss)) return { error: 'bad result', code: 400 };

    if (lease.role === 'primary') {
      if (s.primary) return { ok: true, note: 'already answered' };
      if (!body || body.length !== this.params.length * 4) return { error: 'gradient has the wrong size', code: 400 };
      if (sha(body) !== sha256) return { error: 'gradient bytes do not match the hash', code: 400 };
      const grad = new Float32Array(this.params.length);
      bytesOf(grad).set(body);
      // A NaN or infinite value would poison every weight at the next update.
      for (let i = 0; i < grad.length; i++) if (!Number.isFinite(grad[i])) return { error: 'gradient has a non-finite value', code: 400 };
      s.primary = { id, sha256, loss, grad, net: lease.net ?? null };
      return { ok: true, role: 'primary', status: 'waiting for a verifier' };
    }

    // verifier
    if (!s.primary || s.accepted || s.verifier) return { ok: true, note: 'already settled' };
    s.verifier = { id, sha256 };
    if (sha256 === s.primary.sha256) {
      const spot = randomInt(1_000_000) < this.spotRate * 1_000_000;
      if (!spot) { this.#accept(slot); return { ok: true, role: 'verifier', status: 'accepted' }; }
    }
    // Disputed or spot-checked: the server computes the truth itself.
    s.checking = true;
    this.pendingChecks++;
    this.#resolve(slot).finally(() => { this.pendingChecks--; this.#maybeApply(); });
    return { ok: true, role: 'verifier', status: 'checking' };
  }

  async #resolve(slot) {
    const r = this.round;
    const s = r.slots[slot];
    const truth = await this.#check({ type: 'grad', step: r.step, tokens: Array.from(this.sequence(slot)), scale: 1 / (this.batch * this.cfg.ctx) });
    if (r !== this.round) return;
    s.checking = false;
    if (truth.error) { s.verifier = null; return; } // checker not ready: re-verify later
    const bad = [];
    if (s.primary.sha256 !== truth.sha256) bad.push(s.primary.id);
    if (s.verifier.sha256 !== truth.sha256) bad.push(s.verifier.id);
    for (const id of bad) { const c = this.#who(id); c.banned = true; c.points = 0; }
    if (s.primary.sha256 === truth.sha256 && s.verifier.sha256 === truth.sha256) this.#accept(slot);
    else if (s.primary.sha256 === truth.sha256) { s.verifier = null; }
    else { s.primary = null; s.verifier = null; }
    await this.#saveContributors();
  }

  #accept(slot) {
    const s = this.round.slots[slot];
    s.accepted = true;
    this.#maybeApply();
  }

  #maybeApply() {
    const r = this.round;
    if (this.applying || this.pendingChecks || !r.slots.every((s) => s.accepted)) return;
    this.applying = this.#apply().finally(() => { this.applying = null; });
  }

  async #apply() {
    const r = this.round;
    const N = this.params.length;
    const g = new Float32Array(N);
    for (const s of r.slots) { const gs = s.primary.grad; for (let i = 0; i < N; i++) g[i] += gs[i]; }
    const norm = this.opt.step(this.params, g, this.lr, this.mask, 1);
    const loss = r.slots.reduce((a, s) => a + s.primary.loss, 0) / (this.batch * this.cfg.ctx);
    const contributors = new Set(r.slots.flatMap((s) => [s.primary.id, s.verifier.id])).size;
    this.step++;
    // Credit a slot only once its gradient is in the weights, and never to
    // someone banned by a later check in the same round.
    for (const s of r.slots) {
      for (const id of [s.primary.id, s.verifier.id]) {
        const c = this.#who(id);
        if (!c.banned) { c.points += this.pointsFor(id); c.slots++; }
      }
    }
    await this.#saveContributors();
    const rec = { step: this.step, loss, lr: this.lr, gradNorm: norm, source: 'grow', contributors };
    if (this.step % this.ckptEvery === 0) rec.paramsSha256 = await this.#saveCkpt();
    await appendFile(this.dir('train-log.jsonl'), `${JSON.stringify(rec)}\n`);
    this.history.unshift({ step: this.step, loss, contributors, at: Date.now() });
    this.history.length = Math.min(this.history.length, 20);
    this.#newRound(); // posts the new params to the checker before any eval
    if (this.step % this.evalEvery === 0) this.#evaluate(this.step).catch(() => {});
  }

  async #evaluate(step) {
    const seqs = this.valOffsets.map((o) => Array.from(this.tokens.subarray(o, o + this.cfg.ctx + 1)));
    const { loss, error } = await this.#check({ type: 'eval', step, seqs });
    if (error) return;
    const val = loss / (seqs.length * this.cfg.ctx);
    this.lastVal = { step, val };
    await appendFile(this.dir('train-log.jsonl'), `${JSON.stringify({ step, val, source: 'grow-eval' })}\n`);
  }

  async #saveCkpt() {
    const N = this.params.length;
    const f = new Float64Array(3 * N);
    for (let i = 0; i < N; i++) f[i] = this.params[i];
    f.set(this.opt.m, N); f.set(this.opt.v, 2 * N);
    await writeFile(new URL(`step-${this.step}.bin`, this.ckptDir), new Uint8Array(f.buffer));
    await writeFile(new URL(`params-${this.step}.bin`, this.ckptDir), Buffer.from(bytesOf(this.params)));
    const paramsSha256 = sha(bytesOf(this.params));
    const meta = { step: this.step, t: this.opt.t, b1t: this.opt.b1t, b2t: this.opt.b2t, paramsSha256, cfg: this.cfg, source: 'grow' };
    // Write-then-rename so a crash never leaves a half-written latest.json.
    await writeFile(new URL('latest.json.tmp', this.ckptDir), JSON.stringify(meta, null, 2));
    await rename(new URL('latest.json.tmp', this.ckptDir), new URL('latest.json', this.ckptDir));
    // Keep the newest keepCkpts full checkpoints (27 MB each at v0.1 size) and
    // the weights of every keepParamsEvery-th step, so disk use stays bounded.
    const old = this.step - this.keepCkpts * this.ckptEvery;
    if (old > 0) {
      await rm(new URL(`step-${old}.bin`, this.ckptDir), { force: true });
      if (old % this.keepParamsEvery !== 0) await rm(new URL(`params-${old}.bin`, this.ckptDir), { force: true });
    }
    return paramsSha256;
  }

  state(session) {
    const r = this.round;
    const id = session ? Grow.contributorId(session) : null;
    const board = [...this.contributors.entries()].filter(([, c]) => !c.banned && c.points > 0)
      .sort((a, b) => b[1].points - a[1].points).slice(0, 10).map(([cid, c]) => ({ id: cid, points: c.points, slots: c.slots }));
    return {
      step: this.step, startStep: this.startStep, batch: this.batch, lr: this.lr, paramsSha256: this.paramsSha,
      accepted: r.slots.filter((s) => s.accepted).length,
      computed: r.slots.filter((s) => s.primary).length,
      leaderboard: board,
      you: id ? { id, ...(this.contributors.get(id) || { points: 0, slots: 0, banned: false }) } : null,
      recent: this.history.slice(0, 10),
      lastVal: this.lastVal || null,
    };
  }

  /** Stop the checker after any step being applied and any save in flight. */
  async close() {
    await this.applying;
    await this.saving;
    await this.worker?.terminate();
  }
}
