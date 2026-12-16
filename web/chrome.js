// Page chrome shared by every view: the token bar above the header, the
// social links, and in-page jumps on long pages such as Docs.
// The token request is a plain GET with no id, like the rest of the page.

import { LINKS } from './links.js';
import { reduce } from './util.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const short = (h) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '');

// ---------- socials ----------
const ICONS = {
  x: ['X', 'M18.9 2H22l-7.6 8.7L23.3 22h-7l-5.5-7.2L4.5 22H1.4l8.1-9.3L1 2h7.1l5 6.6L18.9 2zm-1.2 18h1.7L7.4 3.9H5.6L17.7 20z'],
  telegram: ['Telegram', 'M21.9 4.3 18.6 19.9c-.2 1.1-.9 1.4-1.8.9l-5-3.7-2.4 2.3c-.3.3-.5.5-1 .5l.4-5.1 9.3-8.4c.4-.4-.1-.6-.6-.2L5.9 13.4 1 11.9c-1.1-.3-1.1-1.1.2-1.6L20.5 2.9c.9-.3 1.7.2 1.4 1.4z'],
  github: ['GitHub', 'M12 .5C5.7.5.5 5.7.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.7 1.6.2 2.8.1 3.1.8.8 1.2 1.9 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A11.5 11.5 0 0 0 23.5 12C23.5 5.7 18.3.5 12 .5z'],
};
const NS = 'http://www.w3.org/2000/svg';
for (const nav of $$('[data-socials]')) {
  for (const [key, url] of Object.entries(LINKS)) {
    if (!url || !ICONS[key]) continue;
    const [name, d] = ICONS[key];
    const a = document.createElement('a');
    a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.setAttribute('aria-label', `Swornet on ${name}`);
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d);
    svg.append(p); a.append(svg); nav.append(a);
  }
  nav.hidden = !nav.children.length;
}

// ---------- token bar ----------
async function loadToken() {
  let t = null;
  try { const r = await fetch('/api/token', { cache: 'no-store', credentials: 'omit' }); if (r.ok) t = await r.json(); } catch { /* keep the waiting text */ }
  if (!t?.launched) return;
  $('.tokenbar').setAttribute('data-live', '');
  $('[data-tb-text]').textContent = 'is live on Robinhood Chain. Check the address before you buy: this is the only one.';
  const ca = $('[data-tb-ca]');
  ca.hidden = false; ca.dataset.copy = t.address;
  ca.setAttribute('aria-label', `Contract address ${t.address}, copy`);
  $('[data-tb-addr]').textContent = short(t.address);
  const buy = $('[data-tb-buy]');
  if (/^https:\/\//.test(t.pons || '')) { buy.href = t.pons; buy.hidden = false; }
}
loadToken();
setInterval(() => { if (document.visibilityState === 'visible') loadToken(); }, 5 * 60_000);

// ---------- jumps inside a page (Docs table of contents) ----------
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-jump]');
  if (!a) return;
  e.preventDefault();
  document.getElementById(a.dataset.jump)?.scrollIntoView({ behavior: reduce.matches ? 'auto' : 'smooth', block: 'start' });
});
