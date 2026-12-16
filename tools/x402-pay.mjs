// x402 buyer: call a paid Seed endpoint and pay with USDG (EIP-3009).
//
//   BUYER_KEY=0x... node tools/x402-pay.mjs https://host/api/x402/seed '{"prompt":"The liberty of"}'
//   node tools/x402-pay.mjs --address        (prints the address of BUYER_KEY)
//
// Flow: POST without payment -> 402 with terms -> sign a transferWithAuthorization
// for exactly the asked amount to the asked payee -> POST again with X-PAYMENT.
// Refuses terms above MAX_PRICE (USDG base units, default 10000 = 0.01 USDG),
// on another network, or in another asset than USDG. The buyer needs no ETH:
// the server's facilitator pays the gas. BUYER_KEY is never printed.
import { randomBytes } from 'node:crypto';
import { addr, signTyped } from 'micro-eth-signer';
import { typedData, USDG } from './x402.js';

const key = process.env.BUYER_KEY;
if (!/^0x[0-9a-fA-F]{64}$/.test(key || '')) { console.error('Set BUYER_KEY (0x + 64 hex) in the environment.'); process.exit(1); }
const buyer = addr.fromPrivateKey(key);
if (process.argv[2] === '--address') { console.log(buyer); process.exit(0); }

const [url, bodyJson = '{}'] = process.argv.slice(2);
if (!/^https?:\/\//.test(url || '')) { console.error('Usage: node tools/x402-pay.mjs <url> [json body]'); process.exit(1); }
const MAX_PRICE = BigInt(process.env.MAX_PRICE || 10000);
const body = JSON.parse(bodyJson);
const post = (payment) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(payment ? { 'x-payment': payment } : {}) }, body: JSON.stringify(body) });

const first = await post();
if (first.status !== 402) { console.log(`HTTP ${first.status} without payment:`, await first.text()); process.exit(first.ok ? 0 : 1); }
const terms = (await first.json()).accepts?.[0];
if (!terms) throw new Error('402 without payment terms');
if (terms.scheme !== 'exact' || terms.network !== 'robinhood') throw new Error(`unsupported terms ${terms.scheme}/${terms.network}`);
if (terms.asset.toLowerCase() !== USDG.address.toLowerCase()) throw new Error(`refusing asset ${terms.asset}: not USDG`);
const price = BigInt(terms.maxAmountRequired);
if (price > MAX_PRICE) throw new Error(`price ${price} is above MAX_PRICE ${MAX_PRICE}`);
console.log(`paying ${Number(price) / 1e6} USDG from ${buyer} to ${terms.payTo} for ${terms.resource}`);

const now = Math.floor(Date.now() / 1000);
const a = { from: buyer, to: terms.payTo, value: price.toString(), validAfter: String(now - 60), validBefore: String(now + Math.min(terms.maxTimeoutSeconds || 120, 300)), nonce: `0x${randomBytes(32).toString('hex')}` };
const signature = signTyped(typedData(terms.extra?.chainId || 4663, a, terms.asset), key);
const payment = Buffer.from(JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'robinhood', payload: { signature, authorization: a } })).toString('base64');

const paid = await post(payment);
const receipt = paid.headers.get('x-payment-response');
const out = await paid.json().catch(() => ({}));
console.log(`HTTP ${paid.status}`);
if (receipt) console.log('settlement:', JSON.parse(Buffer.from(receipt, 'base64').toString()));
console.log(JSON.stringify(out, null, 2).slice(0, 2000));
process.exit(paid.ok ? 0 : 1);
