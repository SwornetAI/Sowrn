// Arena view: prompt golf against Swornet. Points only.
//
// Flow: seal (commit) a prompt while the commit window is open; after it
// closes, the sampling seed comes from the first Robinhood Chain block after
// the deadline; then this page reveals the prompt and salt, Swornet plays it on
// the server, and the result comes back with a replayable receipt.
import { encodeReceipt } from '../engine/receipts.js';
import { $, el, store, readSession, getSession, sessionHeaders } from './util.js';

const PENDING = 'seed.arena.pending';
const VERSION = 'seed-arena-v1';

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (text) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const usesWord = (prompt, word) => new RegExp(`(^|[^a-z])${escapeRe(word)}([^a-z]|$)`, 'i').test(prompt);

function fmtLeft(ms) {
  if (ms <= 0) return 'now';
  const s = Math.ceil(ms / 1000);
  const m = Math.floor(s / 60);
  return m >= 1 ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`;
}

let state = null;
let chain = null;
let revealing = false;
fetch('/dist/chain.json').then((r) => (r.ok ? r.json() : null)).then((c) => { chain = c; }).catch(() => {});

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { ...sessionHeaders(true), 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: sessionHeaders(false) });
  const j = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  return { ok: res.ok, status: res.status, body: j };
}

function phaseText(s) {
  const now = Date.now();
  if (s.phase === 'commit') return `Commit window open: ${fmtLeft(s.commitEndsAt - now)} left to seal a prompt. ${s.commits} sealed so far.`;
  if (s.phase === 'reveal') {
    return s.seed == null
      ? 'Commit window closed. Waiting for the first Robinhood Chain block after the deadline…'
      : `Reveal window: ${fmtLeft(s.endsAt - now)} left. Sealed prompts are being revealed and played.`;
  }
  return 'Settling the round. The next one opens in a moment.';
}

function renderResult(p) {
  const box = $('arena-result');
  if (!p || p.round !== state?.round) { box.hidden = true; return; }
  box.hidden = false;
  if (!p.result && p.done) {
    const y = state?.you?.result;
    box.replaceChildren(el('p', { className: 'small', textContent: y ? `Revealed in another tab: ${y.score === null ? 'miss' : `word ${y.score + 1}`}${y.beatAI ? ', you beat the AI' : ''}.` : 'Revealed in another tab.' }));
    return;
  }
  if (!p.result) {
    box.replaceChildren(el('p', { className: 'small' }, el('strong', { textContent: 'Sealed: ' }), el('span', { className: 'muted', textContent: `“${p.prompt}”. It is revealed automatically after the commit window closes, as long as this page is open in that window.` })));
    return;
  }
  const r = p.result;
  const verdict = r.score === null ? 'Swornet never said the word.' : `Swornet said “${r.target}” at word ${r.score + 1}.`;
  const vs = r.baseline === null ? 'Swornet alone never said it.' : `Swornet alone said it at word ${r.baseline + 1}.`;
  box.replaceChildren(
    el('p', { className: `verdict ${r.beatAI ? 'ok' : ''}`, textContent: r.beatAI ? 'You beat the AI.' : r.score === null ? 'Miss.' : 'Hit.' }),
    el('p', { className: 'small', textContent: `${verdict} ${vs}` }),
    el('div', { className: 'output' }, el('span', { className: 'prompt', textContent: p.prompt }), r.output),
    el('p', { className: 'small' }, el('a', { href: `#r=${r.link}`, textContent: 'Replay this receipt' }), el('span', { className: 'muted', textContent: ' in Verify: same model, same seed, same words.' })),
  );
}

function render(s) {
  $('arena-target').textContent = s.target;
  const you = s.you;
  $('arena-facts').replaceChildren(...[
    [`#${s.round.toLocaleString()}`, 'round'],
    [`${s.commits} / ${s.maxCommits}`, 'prompts sealed'],
    [s.baseline ? (s.baseline.score === null ? 'miss' : `word ${s.baseline.score + 1}`) : '–', 'Swornet\'s own attempt'],
    [you ? `${you.points}` : '0', `your points${s.holder ? ' (holder ×2)' : ''}`],
  ].map(([b, t]) => el('div', {}, el('b', { textContent: b }), el('span', { textContent: t }))));
  $('arena-phase').textContent = phaseText(s);

  const pending = store.get(PENDING, null);
  const canCommit = s.phase === 'commit' && !you?.committed;
  $('arena-commit').disabled = !canCommit;
  $('arena-prompt').disabled = !canCommit;
  if (!canCommit) {
    $('arena-status').textContent = you?.committed ? 'You have sealed a prompt this round.' : s.phase === 'commit' ? '' : 'Sealing opens with the next round.';
  }
  renderResult(pending);

  $('arena-board').classList.toggle('plain', !s.leaderboard.length);
  $('arena-board').replaceChildren(...(s.leaderboard.length
    ? s.leaderboard.map((c) => el('li', {}, el('code', { textContent: c.id }), ` ${c.points} points${c.id === you?.id ? ' (you)' : ''}`))
    : [el('li', { className: 'muted', textContent: 'No points yet. The first round is open.' })]));

  const last = s.last;
  $('arena-last-head').textContent = last ? `Round #${last.round.toLocaleString()}, target “${last.target}”` : '';
  $('arena-last').replaceChildren(...(last?.results?.length
    ? last.results.map((r) => el('li', {}, el('code', { textContent: r.id }), ` ${r.score === null ? 'miss' : `word ${r.score + 1}`}${r.beatAI ? ', beat the AI' : ''} · ${r.points} points${r.holder ? ' (holder)' : ''}`))
    : [el('li', { className: 'muted', textContent: last ? 'Nobody revealed a prompt that round.' : 'No round settled yet on this server.' })]));

  const rec = [['Version', s.version], ['Sealed prompts root', s.commitRoot], ['Previous seed hash', s.prevHash]];
  const dl = $('arena-record');
  dl.replaceChildren();
  for (const [k, v] of rec) dl.append(el('dt', { textContent: k }), el('dd', {}, el('code', { textContent: v || '–' })));
  dl.append(el('dt', { textContent: 'Dice block' }));
  if (s.block) {
    const label = `#${s.block.number.toLocaleString()} → seed ${s.seed}`;
    dl.append(el('dd', {}, chain?.explorer
      ? el('a', { href: `${chain.explorer}/block/${s.block.number}`, target: '_blank', rel: 'noopener noreferrer', textContent: label })
      : el('code', { textContent: label })));
  } else {
    dl.append(el('dd', { className: 'muted', textContent: 'Not drawn yet: it is the first block after the commit window closes.' }));
  }
}

async function maybeReveal(s) {
  const p = store.get(PENDING, null);
  if (!p || p.result || p.done || p.round !== s.round || revealing) return;
  if (s.phase !== 'reveal' || s.seed == null || !s.you?.committed) return;
  revealing = true;
  $('arena-status').textContent = 'Revealing your prompt. Swornet is playing it…';
  try {
    const r = await api('/api/arena/reveal', { prompt: p.prompt, salt: p.salt });
    if (r.ok) {
      p.result = { target: r.body.target, score: r.body.score, beatAI: r.body.beatAI, baseline: r.body.baseline, output: r.body.output, link: encodeReceipt(r.body.receipt) };
      store.set(PENDING, p);
      $('arena-status').textContent = 'Revealed.';
    } else if (/Already revealed/.test(r.body.error || '')) {
      p.done = true;
      store.set(PENDING, p);
      $('arena-status').textContent = 'Already revealed earlier.';
    } else {
      $('arena-status').textContent = r.body.error || 'Reveal failed; retrying shortly.';
    }
  } catch {
    $('arena-status').textContent = 'Could not reach the server; retrying shortly.';
  }
  revealing = false;
}

async function refresh() {
  if ($('view-arena').hidden) return;
  try {
    const r = await api('/api/arena/state');
    if (!r.ok || !r.body.ready) throw new Error(r.body.error || 'Arena is starting');
    state = r.body;
    $('arena-unavailable').hidden = true;
    $('arena-live').hidden = false;
    render(state);
    await maybeReveal(state);
    render(state);
  } catch (e) {
    $('arena-unavailable').hidden = false;
    $('arena-unavailable').textContent = `Arena is not available here: ${e.message || 'server unreachable'}.`;
    $('arena-live').hidden = true;
  }
}

$('arena-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const s = state;
  const prompt = $('arena-prompt').value.trim();
  const status = $('arena-status');
  if (!s || s.phase !== 'commit') { status.textContent = 'The commit window is closed.'; return; }
  if (!prompt || prompt.length > 280) { status.textContent = 'Write a prompt of 1 to 280 characters.'; return; }
  if (usesWord(prompt, s.target)) { status.textContent = `Your prompt may not contain “${s.target}”.`; return; }
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  const commitment = await sha256(`${VERSION}|${s.round}|${prompt}|${salt}`);
  $('arena-commit').disabled = true;
  // Save before sending, so a reload after a successful commit can still reveal.
  store.set(PENDING, { round: s.round, prompt, salt, result: null });
  try {
    const r = await api('/api/arena/commit', { commitment });
    if (!r.ok) {
      store.set(PENDING, null);
      status.textContent = r.body.error || 'Could not seal the prompt.';
      $('arena-commit').disabled = false;
      return;
    }
    status.textContent = `Sealed as #${r.body.index + 1}. Keep this page open after the window closes so it can reveal.`;
    $('arena-prompt').value = '';
  } catch {
    // The commit may have arrived anyway: keep the prompt so it can still be revealed.
    status.textContent = 'Could not reach the server.';
    $('arena-commit').disabled = false;
  }
  refresh();
});

// Countdown between polls.
setInterval(() => { if (state && !$('view-arena').hidden) $('arena-phase').textContent = phaseText(state); }, 1000);
setInterval(refresh, 10000);
addEventListener('hashchange', refresh);
refresh();
