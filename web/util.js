// Helpers shared by the page scripts.

export const $ = (id) => document.getElementById(id);

export const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

export const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '');
export const fmt = (n) => Number(n).toLocaleString('en-US');

// JSON in localStorage. Storage can be off (private mode, blocked cookies):
// reads then fall back to the default and writes do nothing.
export const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage off */ } },
};

// One random id per browser, shared by Grow, Arena and the holder pass. It is
// created when the visitor first acts, never on page load.
const SESSION = 'seed.grow.session';
const isSession = (s) => /^[0-9a-f]{32}$/.test(s || '');

export function readSession() {
  try { const s = localStorage.getItem(SESSION); return isSession(s) ? s : null; } catch { return null; }
}

export function getSession() {
  let s = readSession();
  if (!s) {
    s = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem(SESSION, s); } catch { /* storage off */ }
  }
  return s;
}

export const sessionHeaders = (create) => { const s = create ? getSession() : readSession(); return s ? { 'x-seed-session': s } : {}; };

// Motion
export const reduce = matchMedia('(prefers-reduced-motion: reduce)');
export const easeOut = (t) => 1 - Math.pow(1 - t, 4);
export const clamp01 = (v) => Math.max(0, Math.min(1, v));
