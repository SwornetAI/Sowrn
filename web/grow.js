// Grow view: lend this tab to train the next Swornet.
import { $, el, getSession } from './util.js';

// Created on Start, not on page load; reads send it only if it already exists.
let session = (() => { try { const s = localStorage.getItem('seed.grow.session'); return /^[0-9a-f]{32}$/.test(s || '') ? s : null; } catch { return null; } })();
let worker = null;
let done = 0;
let lastMs = 0;

function setRunning(on) {
  $('grow-start').hidden = on;
  $('grow-stop').hidden = !on;
}

$('grow-start').addEventListener('click', () => {
  session = getSession();
  worker ||= new Worker('/web/grow-worker.js', { type: 'module' });
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'status') $('grow-status').textContent = m.text;
    else if (m.type === 'done') {
      done++;
      lastMs = m.ms;
      $('grow-status').textContent = `${m.role === 'primary' ? 'Computed' : 'Checked'} slot ${m.slot + 1} of step ${m.step} in ${(m.ms / 1000).toFixed(1)} s · ${m.status}`;
      refresh();
    } else if (m.type === 'error') {
      $('grow-status').textContent = m.fatal ? m.text : `${m.text}. Retrying…`;
      if (m.fatal) setRunning(false);
    } else if (m.type === 'stopped') setRunning(false);
  };
  worker.postMessage({ type: 'start', session });
  setRunning(true);
  $('grow-status').textContent = 'Asking for work…';
});

$('grow-stop').addEventListener('click', () => {
  worker?.postMessage({ type: 'stop' });
  $('grow-status').textContent = 'Stopping after the current piece…';
});

async function refresh() {
  if ($('view-grow').hidden) return;
  try {
    const res = await fetch('/api/grow/state', session ? { headers: { 'x-seed-session': session } } : {});
    const s = await res.json();
    if (!res.ok) throw new Error(s.error);
    $('grow-unavailable').hidden = true;
    $('grow-live').hidden = false;
    const facts = [
      [s.step.toLocaleString(), 'training step'],
      [`${s.accepted} / ${s.batch}`, 'slots verified this step'],
      [s.lastVal ? s.lastVal.val.toFixed(3) : '–', `validation loss${s.lastVal ? ` at ${s.lastVal.step}` : ''}`],
      [Math.max(0, s.step - (s.released ?? s.startStep)).toLocaleString(), 'steps grown in browsers'],
    ];
    $('grow-facts').replaceChildren(...facts.map(([b, t]) => el('div', {}, el('b', { textContent: b }), el('span', { textContent: t }))));
    const you = s.you;
    $('grow-you').textContent = you
      ? `You are ${you.id}. ${you.banned ? 'This session was banned for a wrong result.' : `${you.points} points, ${you.slots} verified slots${done ? `, ${done} pieces this visit${lastMs ? `, ${(lastMs / 1000).toFixed(1)} s each` : ''}` : ''}.`}`
      : '';
    $('grow-board').classList.toggle('plain', !s.leaderboard.length);
    $('grow-board').replaceChildren(...(s.leaderboard.length
      ? s.leaderboard.map((c) => el('li', {}, el('code', { textContent: c.id }), ` ${c.points} points${c.id === you?.id ? ' (you)' : ''}`))
      : [el('li', { className: 'muted', textContent: 'No verified work yet. Be the first.' })]));
    $('grow-recent').replaceChildren(...(s.recent.length
      ? s.recent.map((r) => el('li', { textContent: `Step ${r.step}: loss ${r.loss.toFixed(3)}, ${r.contributors} contributor${r.contributors === 1 ? '' : 's'}` }))
      : [el('li', { className: 'muted', textContent: 'No step finished in this server session yet.' })]));
  } catch (e) {
    $('grow-unavailable').hidden = false;
    $('grow-unavailable').textContent = `Grow is not available here: ${e.message || 'server unreachable'}.`;
    $('grow-live').hidden = true;
  }
}

setInterval(refresh, 3000);
addEventListener('hashchange', refresh);
refresh();
