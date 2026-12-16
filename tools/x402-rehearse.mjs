// End-to-end x402 rehearsal on a local Hardhat node with a USDG test double.
//   1. cd contracts && npx hardhat node      (another terminal)
//   2. node tools/x402-rehearse.mjs
// Starts tools/serve.js on port 8099 as the paid API, then pays it like a client.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { addr, signTyped } from 'micro-eth-signer';
import { typedData } from './x402.js';

const RPC = 'http://127.0.0.1:8545';
const API = 'http://127.0.0.1:8099';
let id = 0;
const rpc = async (method, params = []) => {
  const j = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};
const word = (h) => h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const send = async (tx) => rpc('eth_getTransactionReceipt', [await rpc('eth_sendTransaction', [tx])]);
const balance = async (token, who) => BigInt(await rpc('eth_call', [{ to: token, data: `0x70a08231${word(who)}` }, 'latest']));
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`); if (!ok) failures++; };

const [funder, merchant] = await rpc('eth_accounts');
const art = JSON.parse(await readFile(new URL('../contracts/artifacts/contracts/mocks/MockEIP3009.sol/MockEIP3009.json', import.meta.url), 'utf8'));
const token = (await send({ from: funder, data: art.bytecode })).contractAddress;
const buyerKey = `0x${randomBytes(32).toString('hex')}`;
const facKey = `0x${randomBytes(32).toString('hex')}`;
const buyer = addr.fromPrivateKey(buyerKey);
await send({ from: funder, to: addr.fromPrivateKey(facKey), value: '0xde0b6b3a7640000' });
await send({ from: funder, to: token, data: `0x40c10f19${word(buyer)}${(1_000_000).toString(16).padStart(64, '0')}` });
const chainId = Number(await rpc('eth_chainId'));

const server = spawn(process.execPath, ['--use-system-ca', 'tools/serve.js'], {
  env: { ...process.env, PORT: '8099', HOST: '127.0.0.1', GROW: '0', X402_FACILITATOR_KEY: facKey, X402_RPC: RPC, X402_CHAIN_ID: String(chainId), X402_PAY_TO: merchant, X402_ASSET: token },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((res) => server.stdout.once('data', res));

function pay({ value, to = merchant, nonce = `0x${randomBytes(32).toString('hex')}` }) {
  const now = Math.floor(Date.now() / 1000);
  const a = { from: buyer, to, value: String(value), validAfter: String(now - 60), validBefore: String(now + 300), nonce };
  const signature = signTyped(typedData(chainId, a, token), buyerKey);
  return Buffer.from(JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'robinhood', payload: { signature, authorization: a } })).toString('base64');
}
const call = (path, body, payment) => fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(payment ? { 'x-payment': payment } : {}) }, body: JSON.stringify(body) });

try {
  const info = await (await fetch(`${API}/api/x402`)).json();
  check('discovery lists two paid resources', info.resources?.length === 2);
  let r = await call('/api/x402/seed', { prompt: 'The liberty of the individual' });
  const terms = (await r.json()).accepts?.[0];
  check('no payment gives 402 with terms', r.status === 402 && terms?.maxAmountRequired === '1000' && terms.payTo === merchant.toLowerCase());

  const good = pay({ value: 1000 });
  r = await call('/api/x402/seed', { prompt: 'The liberty of the individual' }, good);
  const body = await r.json();
  const pr = JSON.parse(Buffer.from(r.headers.get('x-payment-response') || 'e30=', 'base64').toString());
  check('paid Seed call returns text and receipt', r.status === 200 && typeof body.output === 'string' && /^[0-9a-f]{64}$/.test(body.commitment), `${body.output?.slice(0, 40)}…`);
  check('X-PAYMENT-RESPONSE has the settlement tx', pr.success === true && /^0x[0-9a-f]{64}$/.test(pr.transaction || ''));
  check('merchant got 0.001 USDG', (await balance(token, merchant)) === 1000n);

  r = await call('/api/x402/seed', { prompt: 'again' }, good);
  check('replaying the same authorization is refused', r.status === 402, (await r.json()).error);
  r = await call('/api/x402/seed', { prompt: 'cheap' }, pay({ value: 999 }));
  check('underpayment is refused', r.status === 402, (await r.json()).error);
  r = await call('/api/x402/seed', { prompt: 'elsewhere' }, pay({ value: 1000, to: funder }));
  check('payment to another address is refused', r.status === 402, (await r.json()).error);
  const forged = JSON.parse(Buffer.from(pay({ value: 1000 }), 'base64').toString());
  forged.payload.authorization.value = '5000';
  r = await call('/api/x402/seed', { prompt: 'forged' }, Buffer.from(JSON.stringify(forged)).toString('base64'));
  check('tampered amount fails the signature', r.status === 402, (await r.json()).error);
  check('nothing extra was charged', (await balance(token, merchant)) === 1000n);

  if (process.env.SKIP_GROK !== '1') {
    r = await call('/api/x402/grok', { prompt: 'The liberty of the individual' }, pay({ value: 10000 }));
    const g = await r.json();
    check('paid Grok call answers', r.status === 200 && typeof g.text === 'string', g.text?.slice(0, 40) || g.error);
    check('merchant got 0.011 USDG in total', (await balance(token, merchant)) === 11000n);
  }
} finally {
  server.kill();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall x402 checks passed');
process.exit(failures ? 1 : 0);
