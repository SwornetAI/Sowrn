// Helpers shared by the page scripts.

export const $ = (id) => document.getElementById(id);
export const query = (s, root = document) => root.querySelector(s);
export const queryAll = (s, root = document) => [...root.querySelectorAll(s)];
export const SVG_NS = 'http://www.w3.org/2000/svg';

export const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

export const short = (h, head = 10, tail = 6) => (h ? `${h.slice(0, head)}…${h.slice(-tail)}` : '');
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

function readSession() {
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

const sessionHeaders = (create) => { const s = create ? getSession() : readSession(); return s ? { 'x-seed-session': s } : {}; };

// JSON API call. A POST creates the session if needed; a GET only sends one
// that exists.
export async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { ...sessionHeaders(true), 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: sessionHeaders(false) });
  const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  return { ok: res.ok, status: res.status, body: json };
}

// Ask the wallet to switch chains, adding the chain first if it does not
// know it (error 4902). Without an RPC URL the chain cannot be added.
export async function switchChain(eth, { chainId, name, rpc, explorer }) {
  if (parseInt(await eth.request({ method: 'eth_chainId' }), 16) === chainId) return;
  const id = `0x${chainId.toString(16)}`;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: id }] });
  } catch (e) {
    if (e.code !== 4902 || !rpc) throw e;
    await eth.request({ method: 'wallet_addEthereumChain', params: [{
      chainId: id, chainName: name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: [rpc], blockExplorerUrls: explorer ? [explorer] : [],
    }] });
  }
}

// Motion
export const reduce = matchMedia('(prefers-reduced-motion: reduce)');
export const easeOut = (t) => 1 - Math.pow(1 - t, 4);
export const clamp01 = (v) => Math.max(0, Math.min(1, v));
export const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
