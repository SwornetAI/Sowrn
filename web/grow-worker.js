// Grow worker: leases one training sequence at a time, computes its gradient
// with the same engine as train/worker.js, and returns it. It sends only the
// numbers it computed and a random id kept in this browser.

import { computeGradient } from '../engine/grow-compute.js';
import { toHex } from '../engine/hex.js';

let running = false;
let looping = false;
let session = null;
let params = null;
let paramsSha = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (m) => self.postMessage(m);

const sha256Hex = async (buf) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)));

async function api(path, init = {}) {
  const res = await fetch(path, { ...init, headers: { 'x-seed-session': session, ...(init.headers || {}) } });
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer();
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status });
  return { res, body };
}

async function loop() {
  while (running) {
    try {
      const { body: job } = await api('/api/grow/job', { method: 'POST' });
      if (job.wait) { say({ type: 'status', text: job.reason }); await sleep(4000); continue; }
      if (job.paramsSha256 !== paramsSha) {
        say({ type: 'status', text: `Downloading the weights for step ${job.step}…` });
        const { body } = await api('/api/grow/params');
        if ((await sha256Hex(body)) !== job.paramsSha256) throw new Error('weights did not match their hash');
        params = new Float32Array(body);
        paramsSha = job.paramsSha256;
      }
      say({ type: 'status', text: `${job.role === 'primary' ? 'Computing' : 'Checking'} slot ${job.slot + 1} of step ${job.step}…` });
      const t0 = performance.now();
      const r = computeGradient(job.cfg, params, job.tokens, job.scale);
      const ms = performance.now() - t0;
      if (!running) break;
      const { body: out } = await api('/api/grow/result', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-step': String(job.step), 'x-slot': String(job.slot), 'x-grad-sha256': r.sha256, 'x-loss': String(r.loss) },
        body: job.role === 'primary' ? r.grad.buffer : null,
      });
      say({ type: 'done', role: job.role, step: job.step, slot: job.slot, ms, status: out.status || out.note || 'ok' });
    } catch (e) {
      say({ type: 'error', text: e.message, fatal: e.status === 403 });
      if (e.status === 403) { running = false; break; }
      await sleep(5000);
    }
  }
  looping = false;
  say({ type: 'stopped' });
}

self.onmessage = ({ origin, data: m }) => {
  if (origin && origin !== self.location.origin) return;
  // Start while the old loop is still inside an await resumes it instead of starting a second one.
  if (m.type === 'start') { session = m.session; running = true; if (!looping) { looping = true; loop(); } }
  else if (m.type === 'stop') running = false;
};
