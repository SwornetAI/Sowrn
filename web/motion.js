// Numbers count up the first time they scroll into view. Numbers that the page
// re-renders later (live updates) change in place instead of replaying: a
// freshly inserted node only animates within a moment of opening its page.
import { reduce, easeOut } from './util.js';

const SEL = '.big-num, .stats dd, .facts b, .score b';
const NUM = /^([^\d-]*)(-?[\d,]*\.?\d+)(.*)$/s;
let openedAt = performance.now();
const done = new WeakSet();
const allowed = new WeakSet();

function count(el) {
  if (done.has(el)) return;
  done.add(el);
  if (reduce.matches || !allowed.has(el)) return;
  const m = el.textContent.trim().match(NUM);
  if (!m) return;
  const [, pre, raw, post] = m;
  const target = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(target) || target === 0) return;
  const decimals = (raw.split('.')[1] || '').length;
  const commas = raw.includes(',');
  const final = el.textContent;
  const t0 = performance.now(), dur = 900;
  const frame = (now) => {
    if (el.textContent !== shown) return; // the page changed it: stop
    const k = easeOut(Math.min(1, (now - t0) / dur));
    const v = target * k;
    shown = k < 1 ? pre + (commas ? v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : v.toFixed(decimals)) + post : final;
    el.textContent = shown;
    if (k < 1) requestAnimationFrame(frame);
  };
  let shown = pre + (decimals ? (0).toFixed(decimals) : '0') + post;
  el.textContent = shown;
  requestAnimationFrame(frame);
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); count(e.target); }
}, { threshold: 0.4 });
const watch = (root) => root.querySelectorAll?.(SEL).forEach((el) => { if (!done.has(el)) { allowed.add(el); io.observe(el); } });
const added = (el) => { if (done.has(el)) return; if (performance.now() - openedAt < 2500) allowed.add(el); io.observe(el); };

// Unobserve removed nodes, or re-rendered counters pile up in the observer.
const forget = (el) => { io.unobserve(el); allowed.delete(el); };
new MutationObserver((list) => {
  for (const m of list) {
    for (const n of m.removedNodes) if (n.nodeType === 1) { if (n.matches(SEL)) forget(n); n.querySelectorAll(SEL).forEach(forget); }
    for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches(SEL)) added(n); n.querySelectorAll(SEL).forEach(added); }
  }
}).observe(document.getElementById('main'), { childList: true, subtree: true });
addEventListener('seed:view', () => { openedAt = performance.now(); watch(document); });
watch(document);
