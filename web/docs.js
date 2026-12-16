// The Docs page: the "Start here" guide and the moving flow diagrams.
//
// Guide: one tab per thing a visitor came to do, with the steps to do it.
// Diagrams: a packet runs along each chapter's flow, and every box lights up
// as the packet reaches it. They only run while on screen, and not at all
// under reduced motion, where the boxes stay as drawn.

import { rich } from './rich.js';
import { reduce } from './util.js';

// ---- guide ----
const PATHS = [
  { go: ['#ask', 'Open Ask'], steps: [
    'Open <b>Ask</b>.',
    'Type the opening of a sentence, such as <q>The sea was</q>.',
    'Press <b>Ask</b>. Swornet writes the rest inside this tab, so your words never leave it.',
    'Keep the receipt, or copy its replay link, to prove later what Swornet said.',
  ] },
  { go: ['#verify', 'Open Verify'], steps: [
    'Open <b>Verify</b>.',
    'Paste the replay link or the receipt someone gave you.',
    'Press <b>Replay</b>. Swornet runs again with the same prompt, dice and settings.',
    '<b>Match</b> means those are Swornet\'s real words. <b>No match</b> means the receipt was changed.',
  ] },
  { go: ['#grow', 'Open Grow'], steps: [
    'Open <b>Grow</b>.',
    'Press <b>Start growing</b>. Your tab computes one slice of a training step.',
    'Keep the tab open. Another browser recomputes your slice, and the step lands only if both agree.',
    'You earn points when your step lands. Points, not money.',
  ] },
  { go: ['#arena', 'Open Arena'], steps: [
    'Open <b>Arena</b> and read this hour\'s word.',
    'Write a prompt that makes Swornet say it as early as possible, without typing the word yourself.',
    'Press <b>Seal my prompt</b> before entries close. Only a hash of it is sent.',
    'Keep the page open through the reveal. It reveals your prompt, Swornet plays it and you get a score with a receipt.',
  ] },
  { go: ['#agents', 'Read the API'], steps: [
    'POST your prompt to <code>/api/x402/seed</code> with no payment.',
    'Read the 402 reply: the amount, the token and who gets paid.',
    'Sign a USDG <code>transferWithAuthorization</code> for that amount and send the same request with it in <code>X-PAYMENT</code>.',
    'Get the output, its receipt and the settlement transaction. If Swornet fails, nothing is charged.',
  ] },
];

const guide = document.querySelector('[data-guide]');
if (guide) {
  const tabs = [...guide.querySelectorAll('[role="tab"]')];
  const panel = guide.querySelector('[role="tabpanel"]');
  const list = guide.querySelector('[data-guide-steps]');
  const go = guide.querySelector('[data-guide-go]');
  let cur = 0;
  const show = (n, focus) => {
    cur = n;
    tabs.forEach((t, k) => { t.setAttribute('aria-selected', String(k === n)); t.tabIndex = k === n ? 0 : -1; });
    panel.setAttribute('aria-labelledby', tabs[n].id);
    list.replaceChildren(...PATHS[n].steps.map((s) => {
      const span = document.createElement('span');
      rich(span, s);
      const li = document.createElement('li');
      li.append(span);
      return li;
    }));
    go.href = PATHS[n].go[0];
    go.textContent = PATHS[n].go[1];
    panel.classList.remove('g-in');
    if (!reduce.matches) { void panel.offsetWidth; panel.classList.add('g-in'); }
    if (focus) tabs[n].focus();
  };
  tabs.forEach((t, k) => t.addEventListener('click', () => show(k)));
  guide.querySelector('[role="tablist"]').addEventListener('keydown', (e) => {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (!(e.key in keys)) return;
    e.preventDefault();
    show((cur + keys[e.key] + tabs.length) % tabs.length, true);
  });
}

// ---- flow diagrams ----
const NS = 'http://www.w3.org/2000/svg';
const LOOP_MS = 5200;
const diagrams = [...document.querySelectorAll('svg.dg')];

for (const svg of diagrams) {
  const W = svg.viewBox.baseVal.width || 720;
  const boxes = [...svg.querySelectorAll(':scope > g')];
  const arrows = [...svg.querySelectorAll(':scope > path')];
  // The packet travels over 75% of the loop, then the row rests.
  const at = (x) => (x / W) * 0.75 * LOOP_MS;
  boxes.forEach((g) => {
    const r = g.querySelector('rect');
    const cx = r.x.baseVal.value + r.width.baseVal.value / 2;
    g.style.setProperty('--d', `${Math.round(at(cx))}ms`);
  });
  arrows.forEach((p) => {
    const m = /M([\d.]+)/.exec(p.getAttribute('d'));
    p.style.setProperty('--d', `${Math.round(at(m ? Number(m[1]) + 13 : 0))}ms`);
  });
  const trail = document.createElementNS(NS, 'rect');
  trail.setAttribute('class', 'dg-trail');
  trail.setAttribute('x', '-40'); trail.setAttribute('y', '51'); trail.setAttribute('width', '40'); trail.setAttribute('height', '2');
  const pk = document.createElementNS(NS, 'rect');
  pk.setAttribute('class', 'dg-pk');
  pk.setAttribute('x', '-5'); pk.setAttribute('y', '47'); pk.setAttribute('width', '10'); pk.setAttribute('height', '10');
  svg.style.setProperty('--w', `${W + 10}px`);
  svg.style.setProperty('--loop', `${LOOP_MS}ms`);
  svg.prepend(trail, pk); // drawn first, so the boxes sit on top of the packet
}

if (!reduce.matches && 'IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) e.target.toggleAttribute('data-run', e.isIntersecting);
  }, { threshold: 0.4 });
  diagrams.forEach((d) => io.observe(d));
}
