// Grow from the command line: N threads, each with its own anonymous session,
// doing exactly what a browser tab does.
//
//   node tools/grow-client.js [threads] [server]
//   e.g. node tools/grow-client.js 8 http://localhost:8080
//
// Sessions are stored in data/grow/client-sessions.json so points add up
// across runs. Stop with Ctrl+C; a half-done piece is leased again later.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { computeGradient } from '../engine/grow-compute.js';

if (isMainThread) {
  const threads = Number(process.argv[2] || Math.max(1, cpus().length - 2));
  const server = (process.argv[3] || 'http://localhost:8080').replace(/\/$/, '');
  const file = 'data/grow/client-sessions.json';
  const sessions = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : [];
  while (sessions.length < threads) sessions.push(randomBytes(16).toString('hex'));
  await mkdir('data/grow', { recursive: true });
  await writeFile(file, JSON.stringify(sessions));
  console.log(`Growing with ${threads} threads against ${server}`);
  let pieces = 0;
  for (let i = 0; i < threads; i++) {
    const w = new Worker(new URL(import.meta.url), { workerData: { server, session: sessions[i], n: i } });
    w.on('message', (m) => {
      if (m.type === 'done') { pieces++; if (pieces % 8 === 0) console.log(`${pieces} pieces · last: step ${m.step} slot ${m.slot} ${m.role} ${m.status} (${m.ms} ms)`); }
      else if (m.type === 'note') console.log(`[${i}] ${m.text}`);
    });
    w.on('error', (e) => console.error(`[${i}] ${e.message}`));
  }
} else {
  const { server, session } = workerData;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let params = null;
  let paramsSha = null;
  const api = async (path, init = {}) => {
    const res = await fetch(server + path, { ...init, headers: { 'x-seed-session': session, ...(init.headers || {}) } });
    const body = res.headers.get('content-type')?.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status });
    return body;
  };
  for (;;) {
    try {
      const job = await api('/api/grow/job', { method: 'POST' });
      if (job.wait) { await sleep(3000); continue; }
      if (job.paramsSha256 !== paramsSha) {
        const buf = await api('/api/grow/params');
        if (createHash('sha256').update(buf).digest('hex') !== job.paramsSha256) throw new Error('weights hash mismatch');
        params = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
        paramsSha = job.paramsSha256;
      }
      const t0 = Date.now();
      const r = computeGradient(job.cfg, params, job.tokens, job.scale);
      const out = await api('/api/grow/result', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-step': String(job.step), 'x-slot': String(job.slot), 'x-grad-sha256': r.sha256, 'x-loss': String(r.loss) },
        body: job.role === 'primary' ? Buffer.from(r.grad.buffer) : undefined,
      });
      parentPort.postMessage({ type: 'done', step: job.step, slot: job.slot, role: job.role, status: out.status || out.note, ms: Date.now() - t0 });
    } catch (e) {
      parentPort.postMessage({ type: 'note', text: e.message });
      if (e.status === 403) process.exit(0);
      await sleep(3000);
    }
  }
}
