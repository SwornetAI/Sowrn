// The x402 replay on the landing page: one paid answer, in five steps.
//
// A packet travels between the agent, the Swornet server and Robinhood Chain,
// and the panel shows what crosses the wire at each step. It plays
// on a loop while it is on screen.
// The wire text mirrors tools/serve.js and tools/x402.js.

import { rich } from './rich.js';

const root = document.querySelector('[data-xr]');
if (root) init(root);

function init(root) {
  const $ = (s) => root.querySelector(s);
  const tabs = [...root.querySelectorAll('[role="tab"]')];
  const panel = $('#xr-panel');
  const rails = [...root.querySelectorAll('[data-rail]')];
  const nodes = [...root.querySelectorAll('[data-node]')];
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const STEP_MS = 3400;

  // Wire text uses <o></o> for a request arrow, <i></i> for a reply arrow
  // and <c>…</c> for a comment; rich() turns them into spans.
  const WIRE = { o: { cls: 'o', text: '>' }, i: { cls: 'i', text: '<' }, c: { cls: 'c' } };
  const o = '<o></o>', i = '<i></i>';
  const c = (t) => `<c>${t}</c>`;
  const STEPS = [
    {
      title: 'Ask, without paying',
      text: 'The agent posts its prompt with no payment attached. No account, no API key, no sign-up.',
      rail: 0, dir: 'fwd', from: 0, to: 1, tag: 'POST',
      meta: ['Has paid nothing', 'Holds no keys of yours', 'Nothing sent yet'],
      wire: `${o} POST /api/x402/seed
  content-type: application/json

  {"prompt": "The liberty of the individual"}`,
    },
    {
      title: 'Get the exact price',
      text: 'The server answers 402 with the terms: the amount, the token, who gets paid and how long the offer holds. Nothing has run yet.',
      rail: 0, dir: 'back', from: 1, to: 0, tag: '402',
      meta: ['Has paid nothing', 'Quoted 0.001 USDG', 'Nothing sent yet'],
      wire: `${i} HTTP/1.1 402 Payment Required

  {"x402Version": 1, "accepts": [{
    "scheme": "exact", "network": "robinhood",
    "maxAmountRequired": "1000",   ${c('0.001 USDG, 6 decimals')}
    "asset": "USDG", "payTo": "0x0e6b…3aae",
    "maxTimeoutSeconds": 120
  }]}`,
    },
    {
      title: 'Sign, then ask again',
      text: 'The agent signs an EIP-3009 authorization for exactly that amount. Signing is free and moves nothing. The same request goes back with the signature attached.',
      rail: 0, dir: 'fwd', from: 0, to: 1, tag: 'X-PAYMENT',
      meta: ['Signed, not paid', 'Checks the signature', 'Nothing sent yet'],
      wire: `${c('signed in the agent, never sent on its own')}
  transferWithAuthorization
    value 1000  to 0x0e6b…3aae  valid for 120 s

${o} POST /api/x402/seed
  X-PAYMENT: eyJ4NDAyVmVyc2lvbiI6MSwic2NoZW1lIjoi…`,
    },
    {
      title: 'Answer first, then settle',
      text: 'The server runs Swornet. Only when the answer exists does it submit the authorization on chain, and it pays the gas. If the model fails, nothing is submitted.',
      rail: 1, dir: 'fwd', from: 1, to: 2, tag: 'USDG',
      meta: ['Paid 0.001 USDG', 'Paid the gas', 'One transfer, final'],
      wire: `${c('1. run Swornet on the prompt, keep the answer')}
${c('2. only then:')}
${o} USDG.transferWithAuthorization(from, to, 1000, …, v, r, s)
  chain 4663, gas paid by the Swornet server

${i} transaction confirmed`,
    },
    {
      title: 'Answer, receipt, proof of payment',
      text: 'The agent gets the words, a receipt anyone can replay, and the settlement transaction in a header.',
      rail: 0, dir: 'back', from: 1, to: 0, tag: '200',
      meta: ['Paid 0.001 USDG', 'Paid the gas', 'One transfer, final'],
      wire: `${i} HTTP/1.1 200 OK
  X-PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4…

  {"output": " is the first principle of the state…",
   "receipt": {…}, "commitment": "12e5f566…",
   "replay": "${location.origin}/#r=…"}`,
    },
  ];

  let step = 0, timer = 0, visible = false, held = false;

  function show(n, animate = true) {
    step = n;
    const s = STEPS[n];
    tabs.forEach((t, k) => {
      const on = k === n;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      t.toggleAttribute('data-done', k < n);
    });
    panel.setAttribute('aria-labelledby', tabs[n].id);
    $('[data-xr-title]').textContent = s.title;
    $('[data-xr-text]').textContent = s.text;
    rich($('[data-xr-wire]'), s.wire, WIRE);
    s.meta.forEach((m, k) => { $(`[data-xr-meta="${k}"]`).textContent = m; });
    nodes.forEach((el, k) => {
      el.toggleAttribute('data-from', k === s.from);
      el.toggleAttribute('data-to', k === s.to);
    });
    rails.forEach((r, k) => {
      r.removeAttribute('data-go');
      r.querySelector('b').textContent = k === s.rail ? s.tag : '';
    });
    const rail = rails[s.rail];
    if (animate && !reduce.matches) void rail.offsetWidth; // restart the run
    rail.dataset.go = s.dir;
    rail.toggleAttribute('data-still', !animate || reduce.matches);
    panel.classList.remove('xr-in');
    if (animate && !reduce.matches) { void panel.offsetWidth; panel.classList.add('xr-in'); }
  }

  // Loops for as long as it is on screen. Keyboard focus inside it holds the
  // current step so it can be read; a tab click jumps there and rolls on.
  function schedule() {
    clearTimeout(timer);
    root.removeAttribute('data-playing');
    if (!visible || held || reduce.matches) return;
    void root.offsetWidth;
    root.setAttribute('data-playing', '');
    timer = setTimeout(() => { show((step + 1) % STEPS.length); schedule(); }, STEP_MS);
  }

  root.style.setProperty('--xr-ms', `${STEP_MS}ms`);
  tabs.forEach((t, k) => t.addEventListener('click', () => { show(k); schedule(); }));
  root.querySelector('[role="tablist"]').addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (d === undefined) return;
    e.preventDefault();
    const n = (step + d + STEPS.length) % STEPS.length;
    show(n);
    tabs[n].focus();
    schedule();
  });
  const hold = (on) => { held = on; schedule(); };
  root.addEventListener('focusin', () => hold(true));
  root.addEventListener('focusout', (e) => { if (!root.contains(e.relatedTarget)) hold(false); });

  show(0, false);
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      const now = entries.some((e) => e.isIntersecting);
      if (now && !visible && !reduce.matches) show(step);
      visible = now;
      schedule();
    }, { threshold: 0.4 }).observe(root);
  } else { visible = true; schedule(); }
}
