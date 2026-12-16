// Agents page: prices and status from /api/x402/info, and a live look at the
// first step of the flow (the 402 terms). The example request carries a fixed
// sentence, never anything the visitor typed, and no payment.

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const EXAMPLE = { prompt: 'The liberty of the individual' };
const usdg = (base) => String(Number(base) / 1e6);

$$('[data-x-host]').forEach((e) => { e.textContent = location.origin; });

let loaded = false;
async function load() {
  const st = $('[data-x-status]');
  let info = null, code = 0;
  try {
    const r = await fetch('/api/x402/info', { cache: 'no-store', credentials: 'omit' });
    code = r.status;
    if (r.ok) info = await r.json();
  } catch { /* offline */ }
  if (!info) {
    st.dataset.state = 'off';
    st.textContent = code === 503 ? 'The paid API is switched off on this server. The prices below are the defaults.' : 'Could not reach the paid API. Check your connection and reload.';
    return;
  }
  loaded = true;
  for (const r of info.resources || []) {
    const kind = r.path.split('/').pop();
    $$(`[data-x-price="${kind}"]`).forEach((e) => { e.textContent = usdg(r.price); });
  }
  st.dataset.state = info.open ? 'open' : 'paused';
  st.textContent = info.open
    ? `Open now. Payments go to ${info.payTo.slice(0, 6)}…${info.payTo.slice(-4)} on Robinhood Chain, in USDG.`
    : 'Paused for a moment while the gas wallet is topped up. Requests get a clear error until then.';
}

$('#x-terms-btn').addEventListener('click', async () => {
  const btn = $('#x-terms-btn'), out = $('[data-x-out]');
  btn.disabled = true;
  let text;
  try {
    const r = await fetch('/api/x402/seed', { method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify(EXAMPLE) });
    let body = await r.text();
    try { body = JSON.stringify(JSON.parse(body), null, 2); } catch { /* not JSON */ }
    text = `HTTP ${r.status}${r.status === 402 ? ' Payment Required' : ''}\n\n${body}`;
  } catch {
    text = 'The request did not go through. Check your connection and try again.';
  }
  out.firstElementChild.textContent = text;
  out.hidden = false;
  btn.disabled = false;
});

addEventListener('seed:view', ({ detail }) => { if (detail.name === 'agents' && !loaded) load(); });
if (document.body.dataset.view === 'agents') load();
