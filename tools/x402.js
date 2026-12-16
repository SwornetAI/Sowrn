// x402 payments in USDG on Robinhood Chain, with Seed as its own facilitator.
//
// A paid request without X-PAYMENT gets HTTP 402 and the payment terms. The
// client signs an EIP-3009 TransferWithAuthorization for USDG (no gas needed)
// and retries with the signed payload in X-PAYMENT. The server verifies the
// signature, the amount, the time window and the nonce off chain and on chain,
// does the work, then submits transferWithAuthorization from its facilitator
// wallet, which pays only the gas. The response carries X-PAYMENT-RESPONSE
// with the settlement transaction. If the work fails, nothing is settled.

import { Transaction, addr, verifyTyped } from 'micro-eth-signer';

export const USDG = {
  address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  decimals: 6,
  name: 'Global Dollar', // EIP-712 domain, checked against DOMAIN_SEPARATOR on chain
  version: '1',
};
const NETWORKS = new Set(['robinhood', 'eip155:4663']);
const SEL = { transferWithAuthorization: 'e3ee160e', authorizationState: 'e94a0102', balanceOf: '70a08231' };
const TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
  ],
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
};

const strip = (h) => String(h).replace(/^0x/, '').toLowerCase();
const word = (h) => strip(h).padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || '');
const fail = (reason) => ({ ok: false, reason });
const KNOWN = new Set(['this authorization was already used', 'payer has too little USDG']);

export function typedData(chainId, a, asset = USDG.address) {
  return {
    types: TYPES,
    primaryType: 'TransferWithAuthorization',
    domain: { name: USDG.name, version: USDG.version, chainId: BigInt(chainId), verifyingContract: asset },
    message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
  };
}

export class X402 {
  /**
   * @param cfg { rpc: (method, params) => Promise, chainId, payTo, facilitatorKey }
   */
  constructor({ rpc, chainId = 4663, payTo, facilitatorKey, asset = USDG.address }) {
    if (!isAddr(payTo)) throw new Error('x402: payTo is not an address');
    if (!/^0x[0-9a-fA-F]{64}$/.test(facilitatorKey || '')) throw new Error('x402: facilitator key missing');
    this.rpc = rpc;
    this.chainId = chainId;
    this.payTo = payTo.toLowerCase();
    this.asset = asset.toLowerCase();
    this.key = facilitatorKey;
    this.facilitator = addr.fromPrivateKey(facilitatorKey).toLowerCase();
    this.reserved = new Set(); // nonces being verified or settled right now
    // One paid request at a time per payer: each request checks the balance
    // alone, so parallel requests could otherwise spend one balance many times.
    this.payers = new Set();
    this.queue = Promise.resolve(); // settlements go one at a time: one tx nonce stream
  }

  requirements({ resource, price, description }) {
    return {
      scheme: 'exact',
      network: 'robinhood',
      maxAmountRequired: String(price),
      resource,
      description,
      mimeType: 'application/json',
      payTo: this.payTo,
      maxTimeoutSeconds: 120,
      asset: this.asset,
      extra: { name: USDG.name, version: USDG.version, chainId: this.chainId, decimals: USDG.decimals },
    };
  }

  static decode(header) {
    try { return JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
  }

  static encodeResponse(obj) {
    return Buffer.from(JSON.stringify(obj)).toString('base64');
  }

  /** Off-chain and on-chain checks. Reserves the nonce on success; call release() or settle() after. */
  async verify(payment, price) {
    if (!payment || payment.x402Version !== 1 || payment.scheme !== 'exact' || !NETWORKS.has(payment.network)) return fail('unsupported payment payload');
    const sig = payment.payload?.signature;
    const a = payment.payload?.authorization;
    if (!a || !/^0x[0-9a-fA-F]{130}$/.test(sig || '')) return fail('missing signature or authorization');
    if (!isAddr(a.from) || !isAddr(a.to) || !/^0x[0-9a-fA-F]{64}$/.test(a.nonce || '')) return fail('malformed authorization');
    let value, after, before;
    try { value = BigInt(a.value); after = BigInt(a.validAfter); before = BigInt(a.validBefore); } catch { return fail('malformed authorization'); }
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (a.to.toLowerCase() !== this.payTo) return fail('payment goes to the wrong address');
    if (value < BigInt(price)) return fail('payment is below the price');
    if (after > now) return fail('authorization is not valid yet');
    if (before < now + 30n) return fail('authorization expires too soon');
    let good = false;
    try { good = verifyTyped(sig, typedData(this.chainId, a, this.asset), a.from); } catch { good = false; }
    if (!good) return fail('signature does not match the payer');
    const payer = a.from.toLowerCase();
    const key = `${payer}:${a.nonce.toLowerCase()}`;
    if (this.reserved.has(key)) return fail('this authorization is already being used');
    if (this.payers.has(payer)) return fail('this payer already has a paid request in progress');
    this.reserved.add(key);
    this.payers.add(payer);
    try {
      const used = await this.rpc('eth_call', [{ to: this.asset, data: `0x${SEL.authorizationState}${word(a.from)}${word(a.nonce)}` }, 'latest']);
      if (BigInt(used) !== 0n) throw new Error('this authorization was already used');
      const bal = await this.rpc('eth_call', [{ to: this.asset, data: `0x${SEL.balanceOf}${word(a.from)}` }, 'latest']);
      if (BigInt(bal) < value) throw new Error('payer has too little USDG');
      // Simulate the exact settlement call.
      await this.rpc('eth_call', [{ from: this.facilitator, to: this.asset, data: this.#calldata(a, sig) }, 'latest']);
    } catch (e) {
      this.release(key);
      return fail(KNOWN.has(e.message) ? e.message : /execution reverted/.test(e.message) ? 'the token rejected this authorization' : 'the payment could not be checked on chain');
    }
    return { ok: true, payer, key, value };
  }

  release(key) {
    this.reserved.delete(key);
    this.payers.delete(key.split(':')[0]);
  }

  #calldata(a, sig) {
    const s = strip(sig);
    const r = s.slice(0, 64), ss = s.slice(64, 128);
    let v = parseInt(s.slice(128, 130), 16);
    if (v < 27) v += 27;
    return `0x${SEL.transferWithAuthorization}${word(a.from)}${word(a.to)}${num(a.value)}${num(a.validAfter)}${num(a.validBefore)}${word(a.nonce)}${num(v)}${r}${ss}`;
  }

  /** Sign, send and wait for one tx from the hot wallet. Callers serialize via #enqueue. */
  async #sendAndWait(to, data, what) {
    const nonce = BigInt(await this.rpc('eth_getTransactionCount', [this.facilitator, 'pending']));
    const gasPrice = BigInt(await this.rpc('eth_gasPrice'));
    const est = BigInt(await this.rpc('eth_estimateGas', [{ from: this.facilitator, to, data }]));
    const tx = Transaction.prepare({ to, value: 0n, data, nonce, chainId: BigInt(this.chainId), maxFeePerGas: gasPrice * 2n, maxPriorityFeePerGas: 0n, gasLimit: (est * 13n) / 10n }, false);
    const signed = tx.signBy(this.key);
    const hash = await this.rpc('eth_sendRawTransaction', [signed.toHex()]);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const rc = await this.rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (rc) return rc.status === '0x1' ? { success: true, transaction: hash } : { success: false, transaction: hash, reason: `${what} reverted` };
    }
    return { success: false, transaction: hash, reason: `${what} not confirmed in time` };
  }

  #enqueue(run) {
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  /** Submit transferWithAuthorization and wait for it. Settlements are serialized. */
  settle(payment, key) {
    return this.#enqueue(async () => {
      const data = this.#calldata(payment.payload.authorization, payment.payload.signature);
      try {
        return await this.#sendAndWait(this.asset, data, 'settlement');
      } catch {
        return { success: false, reason: 'the settlement transaction failed' };
      } finally {
        this.release(key);
      }
    });
  }

  /**
   * Relay someone else's already-authorised call (a holder's ZK vote) from
   * the hot wallet, which only pays gas. Shares the settlement queue so
   * nonces never collide.
   */
  relay(to, data) {
    return this.#enqueue(async () => {
      try {
        return await this.#sendAndWait(to, data, 'relay');
      } catch {
        return { success: false, reason: 'the relay transaction failed' };
      }
    });
  }

  async facilitatorBalance() {
    return BigInt(await this.rpc('eth_getBalance', [this.facilitator, 'latest']));
  }
}
