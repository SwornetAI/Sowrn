// Holders view: lock tokens into the anonymous holder group, take a daily
// holder pass, vote on Swornet's canon through the relay, and collect stealth
// rewards. Everything that needs the token stays off until the server
// publishes dist/holders.json; the rewards panel works before that.
//
// Privacy: holder keys come from one wallet signature that never leaves
// this tab. Proofs say "a member of the holder group", never which one.
import { rpcClient } from '../engine/chain.js';
import { $, el, store, short, getSession, readSession, sessionHeaders } from './util.js';

const KEYS = 'seed.stealth.keys';
const strip = (h) => (String(h).startsWith('0x') ? String(h).slice(2) : String(h));
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const addrWord = (a) => strip(a).toLowerCase().padStart(64, '0');
const hexOf = (v) => `0x${BigInt(v).toString(16)}`;
const fmtUnits = (v, decimals, digits = 4) => {
  const s = BigInt(v).toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).slice(0, digits).replace(/0+$/, '');
  return `${BigInt(whole).toLocaleString()}${frac ? `.${frac}` : ''}`;
};

let lib = null; // the holder bundle, loaded when this view first opens
let cfg = null; // /api/holders
let chain = null; // /dist/chain.json
let rpc = null;
let opened = false;
const w = { from: null, sig: null, ids: [], used: new Map(), nextIndex: 0, group: null, locks: [] };

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { ...sessionHeaders(true), 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: sessionHeaders(false) });
  const j = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  return { ok: res.ok, status: res.status, body: j };
}

// eth_getLogs in spans the RPC accepts.
async function getLogs(filter, fromBlock) {
  const latest = Number(BigInt(await rpc('eth_blockNumber')));
  const SPAN = 5_000_000;
  const out = [];
  for (let a = fromBlock; a <= latest; a += SPAN) {
    const b = Math.min(latest, a + SPAN - 1);
    out.push(...await rpc('eth_getLogs', [{ ...filter, fromBlock: hexOf(a), toBlock: hexOf(b) }]));
  }
  return out;
}

const sel = (sig) => lib.keccakText(sig).slice(0, 10);
const proofJson = (p) => JSON.parse(JSON.stringify(p, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
const artifacts = () => ({ wasm: `/${cfg.zk.wasm}`, zkey: `/${cfg.zk.zkey}` });

// ---- wallet ----
async function ensureChain(eth) {
  const want = cfg.chainId;
  if (parseInt(await eth.request({ method: 'eth_chainId' }), 16) === want) return;
  try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hexOf(want) }] }); } catch (e) {
    if (e.code !== 4902 || !chain) throw e;
    await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: hexOf(want), chainName: chain.name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [chain.rpc], blockExplorerUrls: [chain.explorer] }] });
  }
}

async function sendTx(to, data, label) {
  const eth = window.ethereum;
  await ensureChain(eth);
  // Re-check right before sending: some wallets add a network without switching
  // to it, and the user may have switched accounts since connecting.
  if (parseInt(await eth.request({ method: 'eth_chainId' }), 16) !== cfg.chainId) throw new Error(`your wallet is not on ${chain?.name || 'Robinhood Chain'}; switch to it and try again`);
  const [current] = await eth.request({ method: 'eth_accounts' });
  if (String(current || '').toLowerCase() !== w.from) throw new Error('the wallet account changed since you connected; reload the page and connect again');
  // Simulate first, so a call that would revert costs no gas.
  try { await rpc('eth_call', [{ from: w.from, to, data }, 'latest']); } catch (e) { throw new Error(`${label} would fail: ${e.message}`); }
  const hash = await eth.request({ method: 'eth_sendTransaction', params: [{ from: w.from, to, data, chainId: hexOf(cfg.chainId) }] });
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r) {
      if (r.status !== '0x1') throw new Error(`${label} reverted (${short(hash)})`);
      return hash;
    }
  }
  throw new Error(`${label} not confirmed yet (${short(hash)}); check your wallet`);
}

const callWord = async (to, data, i = 0) => BigInt(`0x${strip(await rpc('eth_call', [{ to, data }, 'latest'])).slice(i * 64, (i + 1) * 64) || '0'}`);

// ---- group and identities ----
async function groupLogs() {
  const { semaphore } = cfg;
  const T = lib.TOPICS;
  return getLogs({ address: semaphore.address, topics: [[T.MemberAdded, T.MembersAdded, T.MemberUpdated, T.MemberRemoved], `0x${word(semaphore.groupId)}`] }, cfg.fromBlock);
}

async function loadGroup() {
  w.group = new lib.Group(lib.groupLeaves(await groupLogs(), cfg.semaphore.groupId));
  w.leafSet = new Set(w.group.members.map(String));
}

// Proposals and votes prove membership in the group CanonVote pinned for the
// round (or the live group, if nobody has acted this round yet). Memberships
// locked during the round are not in it and take part from the next round.
async function roundGroup() {
  const pinned = await callWord(cfg.canonVote.address, `${sel('roundRoot(uint64)')}${word(cfg.round)}`);
  const group = new lib.Group(lib.groupLeaves(await groupLogs(), cfg.semaphore.groupId, pinned === 0n ? null : pinned));
  const members = new Set(group.members.map(String));
  const ids = [...w.used.entries()].filter(([c]) => members.has(c)).map(([, i]) => identity(i));
  if (!ids.length) throw new Error('Memberships locked during this round can vote and propose from the next round.');
  return { group, ids };
}

async function loadLocks() {
  const topic = lib.keccakText('Locked(uint256,address,uint32,uint64,uint256[])');
  const logs = await getLogs({ address: cfg.lock.address, topics: [topic, null, `0x${addrWord(w.from)}`] }, cfg.fromBlock);
  const locks = [];
  for (const l of logs) {
    const d = strip(l.data);
    const wd = (i) => BigInt(`0x${d.slice(i * 64, (i + 1) * 64)}`);
    const off = Number(wd(2)) / 32;
    const n = Number(wd(off));
    const commitments = Array.from({ length: n }, (_, i) => wd(off + 1 + i));
    const id = BigInt(l.topics[1]);
    // locks(uint256) -> (owner, unlockAt, units, withdrawn); unlockAt may have been extended.
    const out = strip(await rpc('eth_call', [{ to: cfg.lock.address, data: `${sel('locks(uint256)')}${word(id)}` }, 'latest']));
    locks.push({ id, units: Number(wd(0)), unlockAt: Number(BigInt(`0x${out.slice(64, 128)}`)), withdrawn: BigInt(`0x${out.slice(192, 256)}`) !== 0n, commitments });
  }
  w.locks = locks;
}

function identity(i) {
  while (w.ids.length <= i) w.ids.push(new lib.Identity(lib.identitySecret(w.sig, w.ids.length)));
  return w.ids[i];
}

// Map every commitment this wallet ever locked to its identity index.
function indexIdentities() {
  const mine = new Set(w.locks.flatMap((l) => l.commitments.map(String)));
  w.used = new Map();
  let misses = 0;
  for (let i = 0; misses < 32 || w.used.size < mine.size; i++) {
    if (i > 4096) break;
    const c = String(identity(i).commitment);
    if (mine.has(c)) { w.used.set(c, i); misses = 0; } else misses++;
  }
  w.nextIndex = w.used.size ? Math.max(...w.used.values()) + 1 : 0;
}

// The next `n` identities that are not in the group yet. Anyone can copy a
// pending lock's commitments into a lock of their own, which makes the
// original revert; those indexes are skipped on the next try.
function freshCommitments(n) {
  const out = [];
  for (let i = w.nextIndex; out.length < n && i < w.nextIndex + 4096; i++) {
    const c = identity(i).commitment;
    if (!w.leafSet.has(String(c))) out.push(c);
  }
  if (out.length < n) throw new Error('no unused identities left for this wallet');
  return out;
}

const activeIdentities = () => [...w.used.entries()].filter(([c]) => w.leafSet.has(c)).map(([, i]) => identity(i));

// ---- calldata ----
function lockCalldata(units, duration, commitments) {
  return `${sel('lock(uint32,uint64,uint256[])')}${word(units)}${word(duration)}${word(96)}${word(commitments.length)}${commitments.map(word).join('')}`;
}
function withdrawCalldata(lockId, siblings) {
  const tails = siblings.map((s) => word(s.length) + s.map(word).join(''));
  let offset = 32 * siblings.length;
  const heads = tails.map((t) => { const h = word(offset); offset += t.length / 2; return h; });
  return `${sel('withdraw(uint256,uint256[][])')}${word(lockId)}${word(64)}${word(siblings.length)}${heads.join('')}${tails.join('')}`;
}

// ---- rendering ----
function setStatus(id, text) { $(id).textContent = text; }

function renderWallet() {
  const sym = cfg.token.symbol;
  const facts = [
    [w.from ? short(w.from) : '–', 'wallet'],
    [w.sig ? `${activeIdentities().length}` : '–', 'your memberships in the group'],
    [w.group ? `${w.group.members.filter((m) => m !== 0n).length}` : '–', 'memberships in total'],
    [`${BigInt(cfg.lock.unitWhole).toLocaleString()} ${sym}`, 'per membership (one vote)'],
  ];
  $('h-facts').replaceChildren(...facts.map(([b, t]) => el('div', {}, el('b', { textContent: b }), el('span', { textContent: t }))));
  $('h-connect').hidden = Boolean(w.from);
  $('h-keys').hidden = !w.from || Boolean(w.sig);
  const ready = Boolean(w.from && w.sig);
  $('h-lock-btn').disabled = !ready;
  const active = ready && activeIdentities().length > 0;
  $('h-pass-btn').disabled = !active;
  $('h-propose-btn').disabled = !(active && cfg.relay);
  document.querySelectorAll('.h-vote').forEach((b) => { b.disabled = !(active && cfg.relay); });
}

function renderLocks() {
  const now = Date.now() / 1000;
  const sym = cfg.token.symbol;
  $('h-locks').replaceChildren(...(w.locks.length ? w.locks.map((l) => {
    const amount = BigInt(l.units) * BigInt(cfg.lock.unitWhole);
    const li = el('li', {}, `Lock #${l.id}: ${l.units} unit${l.units === 1 ? '' : 's'} (${amount.toLocaleString()} ${sym}), `,
      l.withdrawn ? 'withdrawn' : `unlocks ${new Date(l.unlockAt * 1000).toLocaleString()}`);
    if (!l.withdrawn && l.unlockAt <= now) {
      const b = el('button', { type: 'button', className: 'small-btn', textContent: 'Withdraw' });
      b.addEventListener('click', () => withdraw(l, b));
      li.append(' ', b);
    }
    return li;
  }) : [el('li', { className: 'muted', textContent: w.from ? 'No locks from this wallet yet.' : 'Connect a wallet to see your locks.' })]));
}

async function renderBallot() {
  const round = cfg.round;
  const start = new Date((cfg.canonVote.roundStart + round * cfg.canonVote.roundLength) * 1000);
  const end = new Date((cfg.canonVote.roundStart + (round + 1) * cfg.canonVote.roundLength) * 1000);
  $('h-round').textContent = round < 0
    ? `Voting starts ${new Date(cfg.canonVote.roundStart * 1000).toLocaleString()}.`
    : `Round ${round}: ${start.toLocaleDateString()} to ${end.toLocaleString()}. Texts proposed now go on round ${round + 1}'s ballot.${cfg.relay ? '' : ' This server is not relaying votes right now.'}`;
  if (round < 1) { $('h-ballot').replaceChildren(el('li', { className: 'muted', textContent: 'No ballot yet: the first ballot is built from proposals made in round 0.' })); return; }
  const topic = lib.keccakText('Proposed(uint64,uint256,bytes32,string,string)');
  const logs = await getLogs({ address: cfg.canonVote.address, topics: [topic, `0x${word(round)}`] }, cfg.fromBlock);
  if (!logs.length) { $('h-ballot').replaceChildren(el('li', { className: 'muted', textContent: 'Nobody proposed a text for this round.' })); return; }
  const items = [];
  for (const l of logs) {
    const d = strip(l.data);
    const wd = (i) => BigInt(`0x${d.slice(i * 64, (i + 1) * 64)}`);
    const str = (offWord) => {
      const off = Number(wd(offWord)) * 2;
      const len = Number(BigInt(`0x${d.slice(off, off + 64)}`));
      const hx = d.slice(off + 64, off + 64 + len * 2);
      return new TextDecoder().decode(Uint8Array.from(hx.match(/../g) || [], (x) => parseInt(x, 16)));
    };
    const id = BigInt(l.topics[2]);
    const votes = await callWord(cfg.canonVote.address, `${lib.SELECTORS.proposals}${word(id)}`, 2);
    items.push({ id, contentHash: `0x${d.slice(0, 64)}`, uri: str(1), title: str(2), votes });
  }
  items.sort((a, b) => Number(b.votes - a.votes));
  $('h-ballot').replaceChildren(...items.map((p) => {
    const safe = /^(https|ipfs|ar):\/\//.test(p.uri);
    const b = el('button', { type: 'button', className: 'small-btn h-vote', textContent: 'Vote' });
    b.addEventListener('click', () => vote(p, b));
    return el('li', {},
      el('strong', { textContent: p.title }), ` · ${p.votes} vote${p.votes === 1n ? '' : 's'} `, b,
      el('br'), safe ? el('a', { href: p.uri, target: '_blank', rel: 'noopener noreferrer', textContent: p.uri }) : el('span', { textContent: p.uri }),
      el('br'), el('code', { className: 'small', textContent: `sha256 ${strip(p.contentHash)}` }));
  }));
  renderWallet();
}

// ---- actions ----
async function connect() {
  const eth = window.ethereum;
  if (!eth) { setStatus('h-status', 'This needs a browser wallet such as MetaMask or Rabby.'); return; }
  try {
    [w.from] = await eth.request({ method: 'eth_requestAccounts' });
    w.from = w.from.toLowerCase();
    await ensureChain(eth);
    setStatus('h-status', 'Reading your locks…');
    await Promise.all([loadGroup(), loadLocks()]);
    setStatus('h-status', '');
  } catch (e) {
    setStatus('h-status', e.code === 4001 ? 'Cancelled in the wallet.' : `Could not connect: ${e.message}`);
  }
  renderWallet();
  renderLocks();
}

async function createKeys() {
  try {
    const msg = lib.identityMessage(cfg.chainId, cfg.lock.address);
    const hexMsg = `0x${Array.from(new TextEncoder().encode(msg), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    w.sig = await window.ethereum.request({ method: 'personal_sign', params: [hexMsg, w.from] });
    w.ids = [];
    setStatus('h-status', 'Finding your memberships…');
    await new Promise((r) => setTimeout(r, 0));
    indexIdentities();
    setStatus('h-status', `Keys ready. ${activeIdentities().length} membership${activeIdentities().length === 1 ? '' : 's'} active.`);
  } catch (e) {
    setStatus('h-status', e.code === 4001 ? 'Cancelled in the wallet.' : `Could not create keys: ${e.message}`);
  }
  renderWallet();
}

async function lock(ev) {
  ev.preventDefault();
  const units = Number($('h-units').value);
  const days = Number($('h-days').value);
  const minD = cfg.lock.minDuration / 86400, maxD = cfg.lock.maxDuration / 86400;
  if (!Number.isInteger(units) || units < 1 || units > 32) { setStatus('h-lock-status', 'Units must be 1 to 32.'); return; }
  if (!(days >= minD && days <= maxD)) { setStatus('h-lock-status', `Days must be ${minD} to ${maxD}.`); return; }
  const amount = BigInt(cfg.lock.unit) * BigInt(units);
  const sym = cfg.token.symbol;
  const balance = await callWord(cfg.token.address, `${sel('balanceOf(address)')}${addrWord(w.from)}`).catch(() => null);
  if (balance !== null && balance < amount) { setStatus('h-lock-status', `This wallet holds ${fmtUnits(balance, cfg.token.decimals)} ${sym}; ${fmtUnits(amount, cfg.token.decimals)} needed.`); return; }
  const ok = confirm(`Lock ${fmtUnits(amount, cfg.token.decimals)} ${sym} for ${days} days?\n\nTwo transactions: approve, then lock. The tokens come back only after the lock ends. Anyone can see that this wallet locked; nobody can see how it votes.`);
  if (!ok) return;
  const duration = Math.round(days * 86400);
  $('h-lock-btn').disabled = true;
  try {
    await loadGroup();
    const commitments = freshCommitments(units);
    setStatus('h-lock-status', 'Approve in your wallet…');
    await sendTx(cfg.token.address, `${sel('approve(address,uint256)')}${addrWord(cfg.lock.address)}${word(amount)}`, 'Approve');
    setStatus('h-lock-status', 'Lock in your wallet…');
    await sendTx(cfg.lock.address, lockCalldata(units, duration, commitments), 'Lock');
    setStatus('h-lock-status', 'Locked. Updating…');
    await Promise.all([loadGroup(), loadLocks()]);
    indexIdentities();
    setStatus('h-lock-status', 'Locked.');
  } catch (e) {
    setStatus('h-lock-status', e.code === 4001 ? 'Cancelled in the wallet.' : `Could not lock: ${e.message}`);
  }
  renderWallet();
  renderLocks();
}

// Merkle siblings for each commitment of a lock, in removal order.
function withdrawSiblings(l) {
  const g = new lib.Group(w.group.members);
  return l.commitments.map((c) => {
    const idx = g.indexOf(c);
    if (idx < 0) throw new Error('a membership of this lock is missing from the group');
    const { siblings } = g.generateMerkleProof(idx);
    g.removeMember(idx);
    return siblings;
  });
}

async function withdraw(l, btn) {
  const ok = confirm(`Withdraw lock #${l.id}?\n\nIts ${l.units} membership${l.units === 1 ? '' : 's'} leave the holder group and the tokens return to this wallet.`);
  if (!ok) return;
  btn.disabled = true;
  try {
    // The siblings go stale if another lock or withdrawal lands first; then
    // rebuild them from the new group and try again.
    for (let attempt = 1; ; attempt++) {
      await loadGroup();
      try {
        await sendTx(cfg.lock.address, withdrawCalldata(l.id, withdrawSiblings(l)), 'Withdraw');
        break;
      } catch (e) {
        if (e.code === 4001 || attempt === 3 || !/revert|would fail/i.test(e.message)) throw e;
        setStatus('h-status', 'The holder group changed meanwhile. Rebuilding the withdrawal…');
      }
    }
    await Promise.all([loadGroup(), loadLocks()]);
  } catch (e) {
    btn.disabled = false;
    setStatus('h-status', e.code === 4001 ? 'Cancelled in the wallet.' : `Could not withdraw: ${e.message}`);
  }
  renderWallet();
  renderLocks();
}

async function pass() {
  const ids = activeIdentities();
  if (!ids.length) return;
  $('h-pass-btn').disabled = true;
  setStatus('h-pass-status', 'Building the proof in this browser…');
  try {
    await loadGroup();
    const proof = await lib.generateProof(ids[0], w.group, lib.passMessage(getSession()), lib.passScope(cfg.chainId, cfg.lock.address, lib.utcDay()), cfg.zk.depth, artifacts());
    const r = await api('/api/holders/pass', { session: getSession(), proof: proofJson(proof) });
    // app.js sends the session to Grok only while this pass is valid.
    if (r.ok) store.set('seed.holder.passUntil', r.body.until);
    setStatus('h-pass-status', r.ok
      ? `Pass active until ${new Date(r.body.until).toLocaleString()}: double Grow and Arena points, and a Grok allowance after the public cap.`
      : r.body.error || 'The server refused the pass.');
  } catch (e) {
    setStatus('h-pass-status', `Could not build the pass: ${e.message}`);
  }
  $('h-pass-btn').disabled = false;
}

async function vote(p, btn) {
  const ids = activeIdentities();
  if (!ids.length) return;
  const ok = confirm(`Cast ${ids.length} anonymous vote${ids.length === 1 ? '' : 's'} for “${p.title}”?\n\nEach membership votes once per round. Proofs are built here and sent through this server's relay, so no wallet appears next to the vote.`);
  if (!ok) return;
  btn.disabled = true;
  let landed = 0, refused = 0;
  try {
    const { group, ids: voters } = await roundGroup();
    const scope = lib.voteScope(cfg.chainId, cfg.canonVote.address, 'vote', cfg.round);
    for (const [i, id] of voters.entries()) {
      setStatus('h-status', `Vote ${i + 1} of ${voters.length}: building the proof…`);
      const proof = await lib.generateProof(id, group, p.id, scope, cfg.zk.depth, artifacts());
      const r = await api('/api/holders/relay', { action: 'vote', proposalId: p.id.toString(), proof: proofJson(proof) });
      if (r.ok) landed++; else refused++;
    }
    setStatus('h-status', `${landed} vote${landed === 1 ? '' : 's'} landed${refused ? `, ${refused} refused (already voted this round, or the relay is busy)` : ''}.`);
  } catch (e) {
    setStatus('h-status', `Voting stopped: ${e.message}`);
  }
  btn.disabled = false;
  renderBallot().catch(() => {});
}

async function propose(ev) {
  ev.preventDefault();
  const title = $('h-title').value.trim();
  const uri = $('h-uri').value.trim();
  const text = $('h-text').value;
  if (!title || new TextEncoder().encode(title).length > 120) { setStatus('h-propose-status', 'Give a title of up to 120 bytes.'); return; }
  if (!/^(https|ipfs|ar):\/\/\S{3,250}$/.test(uri)) { setStatus('h-propose-status', 'The link must start with https://, ipfs:// or ar://.'); return; }
  if (!text.trim()) { setStatus('h-propose-status', 'Paste the exact text or choose a file.'); return; }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const contentHash = `0x${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  const ok = confirm(`Propose “${title}” for round ${cfg.round + 1}?\n\nOnly public-domain texts may be trained on. The proposal is anonymous; the text's hash is ${contentHash.slice(0, 18)}…`);
  if (!ok) return;
  $('h-propose-btn').disabled = true;
  try {
    const { group, ids } = await roundGroup();
    const scope = lib.voteScope(cfg.chainId, cfg.canonVote.address, 'propose', cfg.round);
    const message = lib.proposalMessage(contentHash, uri, title);
    let done = null, last = '';
    // Each membership proposes at most once per round; try them in turn.
    for (const id of ids) {
      setStatus('h-propose-status', 'Building the proof in this browser…');
      const proof = await lib.generateProof(id, group, message, scope, cfg.zk.depth, artifacts());
      const r = await api('/api/holders/relay', { action: 'propose', contentHash, uri, title, proof: proofJson(proof) });
      if (r.ok) { done = r.body; break; }
      last = r.body.error || `HTTP ${r.status}`;
      if (!/reject|revert/i.test(last)) break;
    }
    setStatus('h-propose-status', done ? `Proposed for round ${done.ballot}.` : `Not proposed: ${last}`);
  } catch (e) {
    setStatus('h-propose-status', `Could not propose: ${e.message}`);
  }
  $('h-propose-btn').disabled = false;
}

// ---- rewards (work before the token) ----
const loadKeys = () => store.get(KEYS, null);

async function renderRewards() {
  const k = loadKeys();
  $('r-gen').textContent = k ? 'Replace reward keys' : 'Create reward keys';
  $('r-backup').hidden = !k;
  $('r-register').hidden = !k;
  $('r-find-wrap').hidden = !(k && cfg?.enabled);
  if (!k) { $('r-meta').textContent = 'No reward keys in this browser yet.'; return; }
  $('r-meta').replaceChildren('Your reward address (safe to share): ', el('code', { textContent: k.metaAddress }));
  try {
    const r = await api('/api/holders/reward-address');
    const reg = r.ok && r.body.metaAddress;
    setStatus('r-status', reg === k.metaAddress.toLowerCase() ? 'Registered for this browser\'s Grow and Arena points.' : reg ? 'A different reward address is registered for this session.' : 'Not registered yet.');
  } catch { /* status stays */ }
}

function genKeys() {
  if (loadKeys() && !confirm('Replace your reward keys?\n\nRewards already sent to the old keys can then only be found with the old backup.')) return;
  store.set(KEYS, lib.stealth.generateKeys());
  renderRewards();
}

function backup() {
  const k = loadKeys();
  if (!k) return;
  const blob = new Blob([JSON.stringify({ kind: 'seed-stealth-keys-v1', ...k }, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: 'seed-reward-keys.json' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function restore(ev) {
  const f = ev.target.files?.[0];
  ev.target.value = '';
  if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    const k = lib.stealth.keysFrom(j.spendingKey, j.viewingKey);
    if (loadKeys() && loadKeys().metaAddress !== k.metaAddress && !confirm('Replace the reward keys in this browser with the backup?')) return;
    store.set(KEYS, k);
    setStatus('r-status', 'Keys restored.');
  } catch (e) {
    setStatus('r-status', `Not a valid key backup: ${e.message}`);
  }
  renderRewards();
}

async function register() {
  const k = loadKeys();
  if (!k) return;
  let r;
  try { r = await api('/api/holders/reward-address', { session: getSession(), metaAddress: k.metaAddress }); }
  catch { setStatus('r-status', 'Could not reach the server.'); return; }
  setStatus('r-status', r.ok ? 'Registered. Rewards for this browser\'s points go to fresh stealth addresses only your keys can open.' : r.body.error || 'Could not register.');
}

async function findRewards() {
  const k = loadKeys();
  if (!k || !cfg?.enabled) return;
  setStatus('r-find-status', 'Scanning payments…');
  try {
    const logs = await getLogs({ address: cfg.stealthPayout.address, topics: [lib.stealth.ANNOUNCEMENT_TOPIC] }, cfg.fromBlock);
    const mine = logs.map(lib.stealth.decodeAnnouncement).filter((a) => lib.stealth.isMine(a, k.viewingKey, k.spendingPubKey));
    const rows = [];
    for (const a of mine) {
      const eth = BigInt(await rpc('eth_getBalance', [a.stealthAddress, 'latest']));
      const meta = strip(a.metadata);
      const isToken = meta.slice(2, 10) === 'a9059cbb';
      const token = isToken ? `0x${meta.slice(10, 50)}` : null;
      const tokenBal = token ? await callWord(token, `${sel('balanceOf(address)')}${addrWord(a.stealthAddress)}`) : 0n;
      rows.push({ a, eth, token, tokenBal });
    }
    $('r-found').replaceChildren(...(rows.length ? rows.map((r) => {
      const li = el('li', {}, el('code', { textContent: short(r.a.stealthAddress) }),
        ` · ${fmtUnits(r.eth, 18, 6)} ETH${r.token ? ` · ${fmtUnits(r.tokenBal, r.token.toLowerCase() === cfg.token.address.toLowerCase() ? cfg.token.decimals : 18)} ${r.token.toLowerCase() === cfg.token.address.toLowerCase() ? cfg.token.symbol : 'tokens'}` : ''} `);
      if (r.eth > 0n || r.tokenBal > 0n) {
        const input = el('input', { type: 'text', placeholder: 'Move to 0x…', spellcheck: false, className: 'small' });
        const b = el('button', { type: 'button', className: 'small-btn', textContent: 'Move' });
        b.addEventListener('click', () => sweep(r, input.value.trim(), b));
        li.append(input, b);
      }
      return li;
    }) : [el('li', { className: 'muted', textContent: 'No payments to your keys yet.' })]));
    setStatus('r-find-status', `${rows.length} payment${rows.length === 1 ? '' : 's'} found among ${logs.length}.`);
  } catch (e) {
    setStatus('r-find-status', `Could not scan: ${e.message}`);
  }
}

async function sweep(r, to, btn) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) { setStatus('r-find-status', 'Enter the address to move the reward to.'); return; }
  const k = loadKeys();
  const ok = confirm(`Move this reward to ${to}?\n\nThe transaction is signed in this browser with the one-time key of the stealth address. Sending it to a wallet you already use links the reward to that wallet.`);
  if (!ok) return;
  btn.disabled = true;
  try {
    const key = lib.stealth.stealthPrivateKey(k.spendingKey, k.viewingKey, r.a.ephemeralPubKey);
    if (lib.stealth.addressOfKey(key) !== r.a.stealthAddress.toLowerCase()) throw new Error('derived key does not match the address');
    const chainId = BigInt(cfg.chainId);
    const maxFee = BigInt(await rpc('eth_gasPrice')) * 2n;
    let nonce = BigInt(await rpc('eth_getTransactionCount', [r.a.stealthAddress, 'pending']));
    const send = async (tx) => {
      const raw = lib.Transaction.prepare({ ...tx, nonce, chainId, maxFeePerGas: maxFee, maxPriorityFeePerGas: 0n }, false).signBy(key).toHex();
      const hash = await rpc('eth_sendRawTransaction', [raw.startsWith('0x') ? raw : `0x${raw}`]);
      nonce++;
      for (let i = 0; i < 60; i++) {
        await new Promise((res) => setTimeout(res, 2000));
        const rc = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
        if (rc) { if (rc.status !== '0x1') throw new Error('transfer reverted'); return hash; }
      }
      throw new Error(`not confirmed yet (${short(hash)})`);
    };
    if (r.token && r.tokenBal > 0n) {
      const data = `${sel('transfer(address,uint256)')}${addrWord(to)}${word(r.tokenBal)}`;
      const est = BigInt(await rpc('eth_estimateGas', [{ from: r.a.stealthAddress, to: r.token, data }]));
      await send({ to: r.token, value: 0n, data, gasLimit: (est * 13n) / 10n });
    }
    const left = BigInt(await rpc('eth_getBalance', [r.a.stealthAddress, 'latest']));
    const value = left - 21000n * maxFee;
    if (value > 0n) await send({ to, value, gasLimit: 21000n });
    setStatus('r-find-status', 'Moved.');
  } catch (e) {
    btn.disabled = false;
    setStatus('r-find-status', `Could not move: ${e.message}`);
  }
}

// ---- boot ----
async function open() {
  if ($('view-holders').hidden) return;
  if (opened) { renderRewards(); return; }
  opened = true;
  try {
    [lib, cfg, chain] = await Promise.all([
      import('/web/vendor/seed-holders.js'),
      api('/api/holders').then((r) => r.body),
      fetch('/dist/chain.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
  } catch (e) {
    $('holders-loading').textContent = `Could not load the holder tools: ${e.message}`;
    opened = false;
    return;
  }
  $('holders-loading').hidden = true;
  if (!cfg?.enabled) {
    $('holders-waiting').hidden = false;
  } else {
    rpc = rpcClient(chain?.rpc || 'https://rpc.mainnet.chain.robinhood.com');
    $('holders-live').hidden = false;
    $('h-days').min = String(cfg.lock.minDuration / 86400);
    $('h-days').max = String(cfg.lock.maxDuration / 86400);
    $('h-days').value = String(Math.max(cfg.lock.minDuration / 86400, Math.min(30, cfg.lock.maxDuration / 86400)));
    $('h-lock-note').textContent = `One unit is ${BigInt(cfg.lock.unitWhole).toLocaleString()} ${cfg.token.symbol} and gives one anonymous membership (one vote). Lock for ${cfg.lock.minDuration / 86400} to ${cfg.lock.maxDuration / 86400} days.`;
    renderWallet();
    renderBallot().catch((e) => { $('h-round').textContent = `Could not read the ballot: ${e.message}`; });
  }
  renderRewards();
}

$('h-connect').addEventListener('click', connect);
$('h-keys').addEventListener('click', createKeys);
$('h-lock-form').addEventListener('submit', lock);
$('h-pass-btn').addEventListener('click', pass);
$('h-propose-form').addEventListener('submit', propose);
$('h-file').addEventListener('change', async (ev) => {
  const f = ev.target.files?.[0];
  if (!f) return;
  try { $('h-text').value = await f.text(); } catch { setStatus('h-status', 'Could not read that file.'); }
});
$('r-gen').addEventListener('click', genKeys);
$('r-backup').addEventListener('click', backup);
$('r-restore').addEventListener('change', restore);
$('r-register').addEventListener('click', register);
$('r-find').addEventListener('click', findRewards);
window.ethereum?.on?.('accountsChanged', () => { w.from = null; w.sig = null; w.ids = []; w.used = new Map(); w.locks = []; if (cfg?.enabled) { renderWallet(); renderLocks(); } });

addEventListener('hashchange', open);
open();
