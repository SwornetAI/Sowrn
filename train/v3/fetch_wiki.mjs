// Fetch plain-text English Wikipedia articles on crypto topics (CC BY-SA 4.0)
// into data/v3/raw/wiki.jsonl. Reference, see-also and link sections are cut.
// node train/v3/fetch_wiki.mjs
import { writeFile } from 'node:fs/promises';

const TITLES = [
  'Bitcoin', 'Ethereum', 'Blockchain', 'Cryptocurrency', 'Cryptocurrency wallet', 'Smart contract', 'Stablecoin',
  'Decentralized finance', 'Non-fungible token', 'Proof of work', 'Proof of stake', 'Bitcoin protocol',
  'Satoshi Nakamoto', 'Cryptographic hash function', 'SHA-2', 'Public-key cryptography', 'Digital signature',
  'Merkle tree', 'Byzantine fault', 'Double-spending', 'Decentralized application', 'Decentralized exchange',
  'Cryptocurrency exchange', 'Initial coin offering', 'Tether (cryptocurrency)', 'USD Coin', 'Solana (blockchain platform)',
  'Cardano (blockchain platform)', 'Dogecoin', 'Litecoin', 'Monero', 'Zcash', 'Zero-knowledge proof', 'Vitalik Buterin',
  'Hal Finney (computer scientist)', 'Bitcoin Cash', 'Lightning Network', 'Uniswap', 'Polygon (blockchain)', 'Chainlink (blockchain)',
  'Cryptocurrency bubble', 'Pump and dump', 'Exit scam', 'Ponzi scheme', 'Phishing', 'Market capitalization',
  'Meme coin', 'Robinhood Markets', 'Decentralized autonomous organization', 'Mt. Gox', 'FTX', 'Terra (blockchain)',
  'Cryptocurrency and crime', 'Bitcoin ATM', 'Ethereum Classic', 'Bitcoin scalability problem', 'Cryptocurrency tumbler',
  'Hardware security module', 'Mnemonic phrase', 'Elliptic-curve cryptography', 'Hash function', 'Peer-to-peer',
  'Distributed ledger', 'Consensus (computer science)', 'Fork (blockchain)', 'Airdrop (cryptocurrency)', 'Tokenization (data security)',
  'Ordinals (Bitcoin)', 'Bitcoin network', 'History of bitcoin', 'Ethereum Foundation', 'Solidity', 'Ether (cryptocurrency)',
  'Wrapped Bitcoin', 'Coinbase', 'Binance', 'Kraken (company)', 'Self-custody', 'Know your customer', 'Money laundering',
  'Arbitrum', 'Optimism (blockchain)', 'Rollup (blockchain)', 'Web3', 'Cryptojacking', 'Crypto winter', 'Inflation',
  'Fiat money', 'Central bank digital currency', 'Paxos Trust Company', 'Automated market maker', 'Liquidity pool',
];
const UA = 'SwornetCorpusBuilder/0.1 (open training corpus; contact via project page)';
const CUT = /\n==+ *(References|See also|External links|Notes|Further reading|Sources|Bibliography|Citations|Footnotes) *==+[\s\S]*$/i;
const out = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const t of TITLES) {
  const u = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|info&inprop=url&explaintext=1&redirects=1&format=json&titles=${encodeURIComponent(t)}`;
  try {
    let j;
    for (let k = 0; k < 6 && !j; k++) {
      await sleep(2500 * (k + 1));
      const body = await (await fetch(u, { headers: { 'user-agent': UA } })).text();
      if (body.startsWith('{')) j = JSON.parse(body);
    }
    if (!j) throw new Error('rate limited');
    const page = Object.values(j.query.pages)[0];
    if (!page.extract) { console.log('missing', t); continue; }
    const text = page.extract.replace(CUT, '').replace(/\n==+ *([^=\n]+?) *==+\n/g, '\n\n$1\n').trim();
    out.push({ title: page.title, url: page.fullurl, revid: page.lastrevid, chars: text.length, text });
    console.log(page.title, text.length);
  } catch (e) { console.log('error', t, e.message); }
}
await writeFile('data/v3/raw/wiki.jsonl', out.map((o) => JSON.stringify(o)).join('\n') + '\n');
console.log('articles', out.length, 'chars', out.reduce((a, o) => a + o.chars, 0));
