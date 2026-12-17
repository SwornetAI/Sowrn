// Swornet's server: static files, the Grok second opinion and the Grow
// coordinator. It logs nothing about requests: Swornet's privacy promise starts here.
//
//   node --use-system-ca tools/serve.js
//
// Binds to 127.0.0.1 unless HOST is set. The Grok key is read from XAI_API_KEY
// (env or .env) and never sent to the browser.
//
// Public deployments behind a reverse proxy set:
//   PUBLIC=1       hide the operator deploy page and its artifacts
//   TRUST_PROXY=1  read the client IP from X-Forwarded-For (per-IP limits)
// IPs are held in memory only, for rate limits, and never written anywhere.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync, existsSync, createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { extname, join, normalize } from 'node:path';
import { Grow } from './grow.js';
import { X402 } from './x402.js';
import { Arena } from './arena.js';
import { Holders, RewardBook, loadHoldersConfig } from './holders.js';
import { rpcClient } from '../engine/chain.js';
import { startSeedRunner } from './seed-runner.js';
import { createReceipt, commitment, encodeReceipt } from '../engine/receipts.js';
import { shapePrompt } from '../engine/prompt.js';

const ROOT = process.cwd();
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.seed': 'application/octet-stream', '.wasm': 'application/wasm', '.zkey': 'application/octet-stream', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};
const ALLOWED = ['/web/', '/engine/', '/dist/'];
const PUBLIC = process.env.PUBLIC === '1';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// Operator records stay off the web; a public server also hides the deploy page.
const BLOCKED = ['/dist/deployments/', ...(PUBLIC ? ['/web/deploy', '/dist/deploy/'] : [])];
const HEADERS = {
  'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
  // The page's own CSP is a meta tag, which cannot forbid framing: do it here.
  'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
};

// ---- Grok ----
function envValue(name) {
  if (process.env[name]) return process.env[name].trim();
  const file = join(ROOT, '.env');
  if (!existsSync(file)) return '';
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') : '';
}
const XAI_KEY = envValue('XAI_API_KEY');
const XAI_MODEL = envValue('XAI_MODEL') || 'grok-4.20-0309-non-reasoning';
const LIMITS = {
  body: 8192, prompt: 2000, answer: 2000, maxTokens: 300, timeoutMs: 30000,
  perMinute: 12, perIpMinute: 4, perDay: Number(process.env.GROK_DAILY_MAX || 300),
  growSessionsPerIp: Number(process.env.GROW_SESSIONS_PER_IP || 4),
  holderPerDay: Number(process.env.GROK_HOLDER_DAILY || 20), relayPerIpHour: Number(process.env.RELAY_PER_IP_HOUR || 20),
};
const SYSTEM = [
  'You give a short second opinion next to Swornet, a tiny open language model that runs in the user\'s browser.',
  'Swornet only continues text. You see the user\'s opening text and, if present, how Swornet continued it.',
  'Continue the opening text yourself in at most three sentences, then add one line starting "Note:" if Swornet\'s continuation contains a factual or grammatical problem worth pointing out.',
  'Plain text only. No markdown. Never claim your answer is verified.',
].join(' ');
let rate = { start: Date.now(), count: 0 };
let daily = { day: new Date().toISOString().slice(0, 10), count: 0 };
const ipRate = new Map(); // ip -> { start, count }, Grok per-IP minute window
const ipSessions = new Map(); // ip -> Map(contributor id -> last seen), Grow

// Behind the reverse proxy the client address comes from X-Forwarded-For.
// TRUSTED_PROXIES (comma-separated addresses) limits which peers may set it.
const TRUSTED_PROXIES = new Set(String(process.env.TRUSTED_PROXIES || '').split(',').map((a) => a.trim()).filter(Boolean));
if (TRUST_PROXY && !TRUSTED_PROXIES.size) console.warn('TRUST_PROXY is on without TRUSTED_PROXIES: only publish the port where the proxy alone can reach it.');
function clientIp(req) {
  const peer = req.socket.remoteAddress || 'unknown';
  if (TRUST_PROXY && (!TRUSTED_PROXIES.size || TRUSTED_PROXIES.has(peer))) {
    // The last entry is the one our proxy wrote; earlier ones come from the client.
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (xff) return networkOf(xff);
  }
  return networkOf(peer);
}
// One IPv6 client usually controls a whole /64, so limits count the /64.
function networkOf(ip) {
  const v = ip.replace(/^::ffff:/, '');
  if (!v.includes(':')) return v;
  const parts = v.split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts[1] ? parts[1].split(':') : [];
  const full = parts.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return `${full.slice(0, 4).map((h) => h.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// Fixed-window counters: allow(name, key, max, windowMs) is true while the key
// has made fewer than max calls in the current window.
const windows = new Map(); // `${name}|${key}` -> { start, count, windowMs }
function allow(name, key, max, windowMs) {
  const now = Date.now();
  const k = `${name}|${key}`;
  let w = windows.get(k);
  if (!w || now - w.start >= windowMs) { w = { start: now, count: 0, windowMs }; windows.set(k, w); }
  if (w.count >= max) return false;
  w.count++;
  return true;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  return !origin || origin === `https://${req.headers.host}` || origin === `http://${req.headers.host}`;
}

// Forget idle entries so the maps stay small.
setInterval(() => {
  const now = Date.now();
  for (const [ip, r] of ipRate) if (now - r.start > 60000) ipRate.delete(ip);
  for (const [k, w] of windows) if (now - w.start >= w.windowMs) windows.delete(k);
  for (const [ip, m] of ipSessions) {
    for (const [id, t] of m) if (now - t > 3600000) m.delete(id);
    if (!m.size) ipSessions.delete(ip);
  }
}, 60000).unref();

function json(res, code, body) {
  res.writeHead(code, { ...HEADERS, 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit = LIMITS.body, raw = false) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('body too large'), { code: 413 });
    parts.push(chunk);
  }
  const buf = Buffer.concat(parts);
  return raw ? buf : buf.toString('utf8');
}

// A JSON object body, or an error with an HTTP code. `null`, arrays and
// numbers are refused, so handlers can read fields without checking.
async function readJson(req, limit = LIMITS.body) {
  let v;
  try { v = JSON.parse(await readBody(req, limit)); } catch (e) { throw e.code ? e : Object.assign(new Error('Invalid JSON.'), { code: 400 }); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Object.assign(new Error('Send a JSON object.'), { code: 400 });
  return v;
}

// ---- Grow (browser training) ----
// On when a checkpoint exists. GROW=0 turns it off.
const growOn = process.env.GROW !== '0' && existsSync(join(ROOT, 'data/ckpt/latest.json')) && existsSync(join(ROOT, 'data/tokens.bin'));
// Holders with a day pass earn 2 points per accepted slot.
const grow = growOn ? new Grow({ root: ROOT, pointsFor: (id) => (holders?.isHolder(id) ? 2 : 1) }) : null;
grow?.ready.catch((e) => console.error(`Grow disabled: ${e.message}`));

async function growRoute(req, res, path) {
  if (!grow) return json(res, 503, { error: 'Grow is not running on this server.' });
  try { await grow.ready; } catch { return json(res, 503, { error: 'Grow failed to start.' }); }
  if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin requests are refused.' });
  // x-grow-session is the older name; clients from before the rename still send it.
  const session = req.headers['x-seed-session'] || req.headers['x-grow-session'];
  if (path === '/api/grow/state' && req.method === 'GET') return json(res, 200, { ...grow.state(session), released: releasedStep });
  if (path === '/api/grow/params' && req.method === 'GET') {
    res.writeHead(200, { ...HEADERS, 'content-type': 'application/octet-stream', 'x-step': String(grow.round.step), 'x-params-sha256': grow.paramsSha });
    return res.end(grow.paramsBytes);
  }
  if (path === '/api/grow/job' && req.method === 'POST') {
    // A few sessions per IP: slows one machine from posing as many contributors.
    const id = Grow.contributorId(session);
    if (id) {
      const ip = clientIp(req);
      const seen = ipSessions.get(ip) || new Map();
      if (!seen.has(id) && seen.size >= LIMITS.growSessionsPerIp) return json(res, 429, { error: 'Too many Grow sessions from this network.' });
      seen.set(id, Date.now());
      ipSessions.set(ip, seen);
    }
    const r = grow.job(session, clientIp(req));
    return json(res, r.code || 200, r);
  }
  if (path === '/api/grow/result' && req.method === 'POST') {
    const step = Number(req.headers['x-step']), slot = Number(req.headers['x-slot']);
    // Check the lease before reading up to a full gradient into memory.
    if (!grow.hasLease(session, step, slot)) return json(res, 409, { error: 'no lease for this slot' });
    let body;
    try { body = await readBody(req, grow.params.length * 4 + 16, true); } catch (e) { return json(res, e.code || 400, { error: e.message }); }
    const r = await grow.submit(session, {
      step, slot,
      sha256: String(req.headers['x-grad-sha256'] || ''), loss: Number(req.headers['x-loss']),
    }, body.length ? body : null);
    return json(res, r.code || 200, r);
  }
  return json(res, 404, { error: 'unknown Grow route' });
}

async function grok(req, res) {
  if (!XAI_KEY) return json(res, 503, { error: 'Grok is not configured on this server.' });
  // Only this page may spend the key: JSON from the same origin, nothing else.
  if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin requests are refused.' });
  if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'Send JSON.' });
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (daily.day !== today) daily = { day: today, count: 0 };
  // Holders with a day pass keep a small allowance after the public cap.
  const hid = holders ? Grow.contributorId(req.headers['x-seed-session']) : null;
  const holderUse = hid && holders.isHolder(hid) ? holderGrok(hid, today) : null;
  if (daily.count >= LIMITS.perDay && !(holderUse && holderUse.count < LIMITS.holderPerDay)) return json(res, 429, { error: 'Grok has answered enough for today. Try again tomorrow.' });
  if (now - rate.start > 60000) rate = { start: now, count: 0 };
  const ip = clientIp(req);
  const mine = ipRate.get(ip) && now - ipRate.get(ip).start <= 60000 ? ipRate.get(ip) : { start: now, count: 0 };
  ipRate.set(ip, mine);
  if (rate.count >= LIMITS.perMinute || mine.count >= LIMITS.perIpMinute) return json(res, 429, { error: 'Too many Grok requests. Wait a minute.' });
  rate.count++; mine.count++; daily.count++;
  if (holderUse) holderUse.count++;

  let input;
  try { input = await readJson(req); } catch (e) { return json(res, e.code, { error: e.message }); }
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const answer = typeof input.seedAnswer === 'string' ? input.seedAnswer.trim() : '';
  if (!prompt || prompt.length > LIMITS.prompt || answer.length > LIMITS.answer) return json(res, 400, { error: `Prompt must be 1-${LIMITS.prompt} characters.` });

  const r = await askGrok(prompt, answer);
  return json(res, r.code, r.body);
}

async function askGrok(prompt, answer) {
  const user = answer ? `Opening text:\n${prompt}\n\nSeed continued:\n${answer}` : `Opening text:\n${prompt}`;
  try {
    const r = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${XAI_KEY}` },
      body: JSON.stringify({ model: XAI_MODEL, max_tokens: LIMITS.maxTokens, temperature: 0.7, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] }),
      signal: AbortSignal.timeout(LIMITS.timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    const text = j.choices?.[0]?.message?.content;
    if (!r.ok || typeof text !== 'string') return { code: 502, body: { error: `Grok did not answer (HTTP ${r.status}).` } };
    return { code: 200, body: { text: text.trim(), model: XAI_MODEL, verified: false } };
  } catch (e) {
    return { code: 504, body: { error: e.name === 'TimeoutError' ? 'Grok timed out.' : 'Could not reach Grok.' } };
  }
}

// ---- x402: paid API in USDG on Robinhood Chain ----
// On when X402_FACILITATOR_KEY is set. Prices in USDG base units (6 decimals).
const X402_PRICES = { seed: BigInt(process.env.X402_PRICE_SEED || 1000), grok: BigInt(process.env.X402_PRICE_GROK || 10000) };
const x402 = (() => {
  const key = envValue('X402_FACILITATOR_KEY');
  if (!key) return null;
  try {
    return new X402({ rpc: rpcClient(envValue('X402_RPC') || 'https://rpc.mainnet.chain.robinhood.com'), chainId: Number(envValue('X402_CHAIN_ID') || 4663), payTo: envValue('X402_PAY_TO') || '0x0e6be01c4ADd76EF7DE047D02A11995b06f93aAe', facilitatorKey: key, ...(envValue('X402_ASSET') ? { asset: envValue('X402_ASSET') } : {}) });
  } catch (e) { console.error(`x402 disabled: ${e.message}`); return null; }
})();
// Refuse paid work while the settlement wallet cannot pay gas, so no work is
// done (or Grok called) for a payment that could never settle.
const X402_MIN_GAS_WEI = BigInt(process.env.X402_MIN_GAS_WEI || 10_000_000_000_000); // 0.00001 ETH
let gasCheck = { at: 0, ok: false };
async function facilitatorFunded() {
  if (Date.now() - gasCheck.at < 60_000) return gasCheck.ok;
  try { gasCheck = { at: Date.now(), ok: (await x402.facilitatorBalance()) >= X402_MIN_GAS_WEI }; }
  catch { gasCheck = { at: Date.now() - 50_000, ok: gasCheck.ok }; } // RPC hiccup: keep last answer, retry in 10 s
  return gasCheck.ok;
}
// Loaded on first use and verified like the browser does. Generation runs in a
// worker thread so a long answer never blocks the site.
let seedModel = null;
async function getSeed() {
  if (!seedModel) {
    seedModel = (async () => {
      const idx = JSON.parse(await readFile(join(ROOT, 'dist/models/index.json'), 'utf8'));
      return startSeedRunner({ dist: join(ROOT, 'dist'), manifestPath: idx.models[idx.latest].path, maxQueue: Number(process.env.SEED_MAX_QUEUE || 8) });
    })();
    seedModel.catch(() => { seedModel = null; }); // a failed load may be retried later
  }
  return seedModel;
}
const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);

async function x402Route(req, res, path) {
  const kind = path.slice('/api/x402/'.length);
  const proto = TRUST_PROXY ? 'https' : 'http';
  const resource = `${proto}://${req.headers.host}${path}`;
  if (!x402) return json(res, 503, { error: 'Paid API is not enabled on this server.' });
  if (kind === '' || kind === 'info') {
    const open = await facilitatorFunded();
    return json(res, 200, {
      x402Version: 1, network: 'robinhood', chainId: x402.chainId, asset: 'USDG', payTo: x402.payTo, open,
      resources: [
        { path: '/api/x402/seed', method: 'POST', price: String(X402_PRICES.seed), body: '{ prompt, settings? }', returns: 'Swornet continuation plus a replayable receipt' },
        { path: '/api/x402/grok', method: 'POST', price: String(X402_PRICES.grok), body: '{ prompt, seedAnswer? }', returns: 'Grok second opinion (unverified)' },
      ],
    });
  }
  if (!(kind in X402_PRICES)) return json(res, 404, { error: 'unknown paid resource' });
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only.' });
  if (kind === 'grok' && !XAI_KEY) return json(res, 503, { error: 'Grok is not configured on this server.' });
  if (!allow('x402', clientIp(req), 30, 60_000)) return json(res, 429, { error: 'Too many paid requests from this network. Wait a minute.' });
  let input;
  try { input = await readJson(req); } catch (e) { return json(res, e.code, { error: e.message }); }
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const answer = typeof input.seedAnswer === 'string' ? input.seedAnswer.trim() : '';
  if (!prompt.trim() || prompt.length > LIMITS.prompt || answer.length > LIMITS.answer) return json(res, 400, { error: `Prompt must be 1-${LIMITS.prompt} characters.` });

  const price = X402_PRICES[kind];
  const terms = x402.requirements({ resource, price, description: kind === 'seed' ? 'Swornet continuation with a replayable receipt' : 'Grok second opinion, unverified' });
  const header = req.headers['x-payment'];
  if (!header) return json(res, 402, { x402Version: 1, error: 'X-PAYMENT header is required', accepts: [terms] });
  if (!(await facilitatorFunded())) return json(res, 503, { error: 'Payments are paused: the settlement wallet has no gas. Nothing was charged.', charged: false });
  const payment = X402.decode(header);
  const v = await x402.verify(payment, price);
  if (!v.ok) return json(res, 402, { x402Version: 1, error: v.reason, accepts: [terms] });

  // Do the work first; settle only if it succeeded.
  let body;
  try {
    if (kind === 'seed') {
      const loaded = await getSeed();
      const base = loaded.manifest.sampling;
      const st = input.settings || {};
      const settings = {
        temperature: clamp(st.temperature, 0, 2, base.temperature), topP: clamp(st.topP, 0.05, 1, base.topP),
        repPenalty: clamp(st.repPenalty, 1, 2, base.repPenalty), maxTokens: Math.round(clamp(st.maxTokens, 8, 200, base.maxTokens)),
        seed: Math.round(clamp(st.seed, 0, 4294967295, base.seed)),
      };
      // A question is wrapped in the model's question template when it has one
      // (v0.2+); input.raw: true sends the text exactly as given.
      const shaped = input.raw === true ? { prompt, stop: undefined } : shapePrompt(prompt, loaded.manifest);
      if (shaped.stop) settings.stop = shaped.stop;
      const ids = await loaded.run(loaded.tokenizer.encode(shaped.prompt), settings, { priority: true });
      const output = loaded.tokenizer.decode(ids);
      const receipt = createReceipt({ modelId: loaded.modelId, prompt: shaped.prompt, settings, output });
      body = { output, receipt, commitment: commitment(receipt), replay: `${proto}://${req.headers.host}/#r=${encodeReceipt(receipt)}` };
    } else {
      const r = await askGrok(prompt.trim(), answer);
      if (r.code !== 200) { x402.release(v.key); return json(res, r.code, { ...r.body, charged: false }); }
      body = r.body;
    }
  } catch (e) {
    x402.release(v.key);
    if (e.code === 503) return json(res, 503, { error: `${e.message} You were not charged.`, charged: false });
    return json(res, 500, { error: 'The work failed; you were not charged.', charged: false });
  }
  const settled = await x402.settle(payment, v.key);
  if (!settled.success) return json(res, 402, { x402Version: 1, error: `Payment could not be settled: ${settled.reason}`, accepts: [terms] });
  res.setHeader('x-payment-response', X402.encodeResponse({ success: true, transaction: settled.transaction, network: 'robinhood', payer: v.payer }));
  res.setHeader('access-control-expose-headers', 'x-payment-response');
  return json(res, 200, body);
}

// ---- holders (token layer) and Arena ----
// Holders: off until dist/holders.json exists (written by the holder deploy
// once the token has launched). Arena: points only, on unless ARENA=0.
const chainRpc = rpcClient(envValue('CHAIN_RPC') || envValue('X402_RPC') || 'https://rpc.mainnet.chain.robinhood.com');
let holders = null;
const rewards = new RewardBook(ROOT); // reward addresses work before the token
const holdersReady = loadHoldersConfig(ROOT).then((cfg) => {
  if (!cfg) return;
  // The x402 hot wallet relays votes; it only pays gas.
  const relayer = x402 ? { facilitator: x402.facilitator, relay: async (to, data) => ((await facilitatorFunded()) ? x402.relay(to, data) : { success: false, reason: 'the relay wallet has no gas' }) } : null;
  holders = new Holders({ root: ROOT, cfg, rpc: chainRpc, relayer });
}).catch((e) => console.error(`holders disabled: ${e.message}`));

const holderGrokUse = new Map(); // contributor id -> { day, count }
function holderGrok(id, day) {
  const u = holderGrokUse.get(id);
  if (u && u.day === day) return u;
  const fresh = { day, count: 0 };
  holderGrokUse.set(id, fresh);
  for (const [k, v] of holderGrokUse) if (v.day !== day) holderGrokUse.delete(k);
  return fresh;
}

async function holdersRoute(req, res, path) {
  await holdersReady;
  if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin requests are refused.' });
  if (path === '/api/holders' && req.method === 'GET') {
    return json(res, 200, holders ? holders.publicConfig() : { enabled: false, waitingFor: 'token', note: 'Locking, anonymous canon votes, holder passes and stealth rewards switch on when the Swornet token launches.' });
  }
  if (path === '/api/holders/reward-address' && req.method === 'GET') {
    await rewards.ready;
    return json(res, 200, { metaAddress: rewards.rewardAddress(req.headers['x-seed-session']) });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only.' });
  const ip = clientIp(req);
  let body;
  try { body = await readJson(req, 16384); } catch (e) { return json(res, e.code, { error: e.message }); }
  if (path === '/api/holders/reward-address') {
    if (!allow('reward', ip, 10, 3_600_000)) return json(res, 429, { error: 'Too many changes from this network. Try again later.' });
    const r = await rewards.setRewardAddress(body.session, body.metaAddress);
    return json(res, r.error ? 400 : 200, r);
  }
  if (!holders) return json(res, 503, { error: 'The holder layer opens when the Swornet token launches.' });
  if (path === '/api/holders/pass') {
    // Each pass costs a proof check and maybe an RPC call.
    if (!allow('pass', ip, 30, 3_600_000)) return json(res, 429, { error: 'Too many pass requests from this network. Try again later.' });
    const r = await holders.pass(body.session, body.proof);
    return json(res, r.error ? 400 : 200, r);
  }
  if (path === '/api/holders/relay') {
    if (!allow('relay', ip, LIMITS.relayPerIpHour, 3_600_000)) return json(res, 429, { error: 'Too many relayed transactions from this network. Try again later.' });
    const r = await holders.relay(body);
    return json(res, r.code, r);
  }
  return json(res, 404, { error: 'unknown holders route' });
}

const BLOCK_TIME_GUESS = 0.25; // seconds; only steers the search window
async function getBlockAfter(ts) {
  const get = async (n) => {
    const b = await chainRpc('eth_getBlockByNumber', [typeof n === 'string' ? n : `0x${n.toString(16)}`, false]);
    return { number: Number(BigInt(b.number)), hash: b.hash, timestamp: Number(BigInt(b.timestamp)) };
  };
  const latest = await get('latest');
  if (latest.timestamp < ts) return null;
  let hi = latest.number;
  let lo = Math.max(0, hi - Math.ceil((latest.timestamp - ts) / BLOCK_TIME_GUESS) - 1000);
  while (lo > 0 && (await get(lo)).timestamp >= ts) lo = Math.max(0, lo - (hi - lo) * 2);
  // Invariant: block lo is before ts (or genesis), block hi is at or after ts.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await get(mid)).timestamp >= ts) hi = mid; else lo = mid;
  }
  return get(hi);
}

const arena = process.env.ARENA === '0' ? null : new Arena({ root: ROOT, getSeed, getBlockAfter });
arena?.ready.catch((e) => console.error(`Arena disabled: ${e.message}`));
if (arena) setInterval(() => arena.tick().catch(() => {}), 15000).unref();

async function arenaRoute(req, res, path) {
  if (!arena) return json(res, 503, { error: 'Arena is not running on this server.' });
  try { await arena.ready; } catch { return json(res, 503, { error: 'Arena failed to start.' }); }
  if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin requests are refused.' });
  await holdersReady;
  const session = req.headers['x-seed-session'];
  const holder = Boolean(holders && holders.isHolder(Grow.contributorId(session)));
  if (path === '/api/arena/state' && req.method === 'GET') return json(res, 200, { ...arena.state(session), holder });
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only.' });
  let body;
  try { body = await readJson(req, 4096); } catch (e) { return json(res, e.code, { error: e.message }); }
  if (path === '/api/arena/commit') {
    const id = Grow.contributorId(session);
    if (id) {
      const ip = clientIp(req);
      const seen = ipSessions.get(ip) || new Map();
      if (!seen.has(id) && seen.size >= LIMITS.growSessionsPerIp) return json(res, 429, { error: 'Too many sessions from this network.' });
      seen.set(id, Date.now());
      ipSessions.set(ip, seen);
    }
    const r = arena.commit(session, body.commitment, { holder });
    return json(res, r.error ? 400 : 200, r);
  }
  if (path === '/api/arena/reveal') {
    const r = await arena.reveal(session, { prompt: body.prompt, salt: body.salt }, { holder });
    return json(res, r.error ? 400 : 200, r);
  }
  return json(res, 404, { error: 'unknown Arena route' });
}

// ---- public landing data ----
// The training step the release Grow continues from stopped at. Steps after
// it were trained in browsers. Grow continues v0.1 (as v0.1.1), whatever the
// latest release is, so this reads 0.1.0 when the server has it.
let releasedStep = 600;
try {
  const idx = JSON.parse(readFileSync(join(ROOT, 'dist/models/index.json'), 'utf8'));
  const man = JSON.parse(readFileSync(join(ROOT, 'dist', (idx.models['0.1.0'] || idx.models[idx.latest]).path), 'utf8'));
  if (Number.isInteger(man.training?.steps)) releasedStep = man.training.steps;
} catch { /* keep the default */ }
// Token address for the CA pill and the Pons link. Lives in its own file so
// the token can launch before the holder contracts are deployed.
async function tokenInfo() {
  try {
    const t = JSON.parse(await readFile(join(ROOT, 'dist/token.json'), 'utf8'));
    if (!/^0x[0-9a-fA-F]{40}$/.test(t.address || '')) return { launched: false };
    const pons = typeof t.pons === 'string' && t.pons.startsWith('https://') ? t.pons : `https://ponsfamily.com/launchpad/${t.address}`;
    return { launched: true, address: t.address, symbol: typeof t.symbol === 'string' ? t.symbol.slice(0, 12) : 'SOWRN', pons };
  } catch { return { launched: false }; }
}

// Training curve for the landing page, read from the same log Grow appends to,
// so it survives restarts. Cached briefly; the file only grows.
let historyCache = { at: 0, body: null };
async function growHistory() {
  if (Date.now() - historyCache.at < 30_000 && historyCache.body) return historyCache.body;
  const points = [];
  try {
    const raw = await readFile(join(ROOT, 'data/train-log.jsonl'), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (!Number.isInteger(r.step)) continue;
        const p = { step: r.step };
        if (Number.isFinite(r.loss)) p.loss = +r.loss.toFixed(4);
        if (Number.isFinite(r.val)) p.val = +r.val.toFixed(4);
        if (r.source === 'grow' || r.source === 'grow-eval') p.grow = true;
        if (Number.isInteger(r.contributors)) p.contributors = r.contributors;
        if (p.loss !== undefined || p.val !== undefined) points.push(p);
      } catch { /* skip a torn line */ }
    }
  } catch { /* no log here */ }
  const body = { released: releasedStep, points: points.slice(-300) };
  historyCache = { at: Date.now(), body };
  return body;
}

// HEY Research Lab badge, fetched by the server so visitors never contact a
// third party. The SVG is served under a sandbox CSP: shown through <img> it
// cannot run script, and opened directly it cannot either.
const HEY_BADGE = 'https://heyresearch.xyz/api/badge/swornet';
let heyCache = { at: 0, svg: null, pending: null };
async function heyBadge() {
  if (Date.now() - heyCache.at < 600_000 && heyCache.svg) return heyCache.svg;
  heyCache.pending ||= (async () => {
    try {
      const r = await fetch(HEY_BADGE, { signal: AbortSignal.timeout(8000), redirect: 'error' });
      const text = r.ok ? await r.text() : '';
      if (text.length < 256 * 1024 && /^\s*<svg[\s>]/.test(text)) heyCache = { ...heyCache, at: Date.now(), svg: text };
    } catch { /* keep the last good copy */ }
    heyCache.pending = null;
    return heyCache.svg;
  })();
  return heyCache.pending;
}

// The v0.1 inscriptions and whether each one is in a Bitcoin block. Fetched
// here so visitors' browsers never contact a block explorer. A confirmed
// transaction never changes, so it is kept; the rest are asked again.
const BTC_APIS = ['https://mempool.space/api/', 'https://blockstream.info/api/'];
const btcTx = new Map(); // txid -> { confirmed, height, time, size, fee }
let btcCache = { at: 0, body: null, pending: null };
async function btcGet(path, as = 'json') {
  for (const base of BTC_APIS) {
    try {
      const r = await fetch(base + path, { signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (r.ok) return as === 'json' ? await r.json() : await r.text();
    } catch { /* try the next explorer */ }
  }
  return null;
}
function btcPieces() {
  const b = JSON.parse(readFileSync(join(ROOT, 'dist/bitcoin.json'), 'utf8'));
  const ins = Object.values(b.inscriptions || {}).find((x) => x.weights?.length);
  if (!ins) return [];
  const txOf = (id) => String(id).replace(/i\d+$/, '');
  return [
    { name: 'Manifest', inscription: ins.inscription },
    ...ins.weights.map((id, i) => ({ name: `Weights ${i + 1}/${ins.weights.length}`, inscription: id })),
    { name: 'Tokenizer', inscription: ins.tokenizer },
    ...(ins.runner ? [{ name: 'Runner page', inscription: ins.runner }] : []),
  ].filter((p) => /^[0-9a-f]{64}i\d+$/.test(p.inscription || '')).map((p) => ({ ...p, txid: txOf(p.inscription) }));
}
async function btcStatus() {
  if (Date.now() - btcCache.at < 60_000 && btcCache.body) return btcCache.body;
  btcCache.pending ||= (async () => {
    try {
      const pieces = btcPieces();
      await Promise.all(pieces.map(async ({ txid }) => {
        if (btcTx.get(txid)?.confirmed) return;
        const t = await btcGet(`tx/${txid}`);
        if (t?.status) btcTx.set(txid, { confirmed: Boolean(t.status.confirmed), height: t.status.block_height ?? null, time: t.status.block_time ?? null, size: t.size ?? null, fee: t.fee ?? null });
      }));
      const tip = Number(await btcGet('blocks/tip/height', 'text')) || null;
      btcCache = { ...btcCache, at: Date.now(), body: { tip, pieces: pieces.map((p) => ({ ...p, ...(btcTx.get(p.txid) || { confirmed: null }) })) } };
    } catch { /* keep the last good answer */ }
    btcCache.pending = null;
    return btcCache.body;
  })();
  return btcCache.pending;
}

// ---- server ----
const server = createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error(`request failed: ${e.message}`);
    if (!res.headersSent) json(res, 500, { error: 'Internal error.' });
    else res.destroy();
  });
});

async function route(req, res) {
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }

  if (path === '/api/health') return json(res, 200, { ok: true, grok: Boolean(XAI_KEY), grow: Boolean(grow), x402: Boolean(x402), arena: Boolean(arena), holders: Boolean(holders) });
  if (path === '/api/token' && req.method === 'GET') return json(res, 200, await tokenInfo());
  if (path === '/api/grow/history' && req.method === 'GET') return json(res, 200, await growHistory());
  if (path === '/api/btc-status' && req.method === 'GET') {
    const body = await btcStatus();
    return body ? json(res, 200, body) : json(res, 502, { error: 'Bitcoin status unavailable.' });
  }
  if (path === '/api/hey-badge' && req.method === 'GET') {
    const svg = await heyBadge();
    if (!svg) { res.writeHead(502, HEADERS).end(); return; }
    res.writeHead(200, { ...HEADERS, 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=600', 'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox" });
    return res.end(svg);
  }
  if (path === '/api/holders' || path.startsWith('/api/holders/')) return holdersRoute(req, res, path);
  if (path.startsWith('/api/arena/')) return arenaRoute(req, res, path);
  if (path.startsWith('/api/grow/')) return growRoute(req, res, path);
  if (path === '/api/x402' || path.startsWith('/api/x402/')) return x402Route(req, res, path === '/api/x402' ? '/api/x402/' : path);
  if (path === '/api/grok') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only.' });
    return grok(req, res);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }

  if (path === '/') path = '/web/index.html';
  const safe = normalize(path).replace(/\\/g, '/');
  if (!ALLOWED.some((p) => safe.startsWith(p)) || BLOCKED.some((p) => safe.startsWith(p)) || safe.includes('..')) { res.writeHead(404).end(); return; }
  const file = join(ROOT, safe);
  try {
    if (!(await stat(file)).isFile()) throw new Error();
    // Font files carry a version in their name, and a release's weight pieces
    // are named in its manifest by sha256 and checked on load, so both may be
    // cached for good. Manifests and dist/models/index.json are not.
    const forever = (safe.startsWith('/web/fonts/') && safe.endsWith('.woff2')) || /^\/dist\/models\/\d+\.\d+\.\d+\/chunks\//.test(safe);
    const cache = forever ? { 'cache-control': 'public, max-age=31536000, immutable' } : {};
    res.writeHead(200, { ...HEADERS, ...cache, 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    if (req.method === 'HEAD') return res.end();
    // Streamed, so many large downloads at once do not fill memory.
    await pipeline(createReadStream(file), res).catch(() => res.destroy());
  } catch {
    if (!res.headersSent) res.writeHead(404).end();
  }
}
// A failure outside a request must not stop the server for everyone.
process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${e?.message || e}`));
// Keep idle connections open longer than the reverse proxy does, so the proxy
// never reuses a connection this server has just closed (that shows as a 502).
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.listen(PORT, HOST, () => console.log(`Swornet on http://localhost:${PORT}${XAI_KEY ? ' · Grok on' : ''}${grow ? ' · Grow on' : ''}`));
