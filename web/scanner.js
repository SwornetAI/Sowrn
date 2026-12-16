// Privacy scanner. Runs entirely in the browser: requests go from the
// viewer straight to the RPC and explorer they choose, never via Swornet.

export const DEFAULTS = {
  rpc: 'https://rpc.mainnet.chain.robinhood.com',
  explorer: 'https://robinhoodchain.blockscout.com',
};

const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function explorerTxs(base, address) {
  const res = await fetch(`${base}/api/v2/addresses/${address}/transactions`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`explorer HTTP ${res.status}`);
  const j = await res.json();
  return (j.items || []).map((t) => ({
    from: t.from?.hash?.toLowerCase(),
    fromName: t.from?.name || t.from?.metadata?.tags?.[0]?.name || null,
    to: t.to?.hash?.toLowerCase() ?? null,
    toName: t.to?.name || t.to?.metadata?.tags?.[0]?.name || null,
    value: t.value,
    time: t.timestamp,
  }));
}

// Fetch what is public about an address. Each part may fail on its own.
export async function collect(address, { rpc: rpcUrl, explorer } = DEFAULTS) {
  if (!isAddress(address)) throw new Error('Enter a 0x address with 40 hex characters.');
  const a = address.toLowerCase();
  const data = { address: a, errors: [] };
  try {
    const [nonce, balance, code] = await Promise.all([
      rpc(rpcUrl, 'eth_getTransactionCount', [a, 'latest']),
      rpc(rpcUrl, 'eth_getBalance', [a, 'latest']),
      rpc(rpcUrl, 'eth_getCode', [a, 'latest']),
    ]);
    data.nonce = parseInt(nonce, 16);
    data.balanceWei = BigInt(balance).toString();
    data.isContract = code && code !== '0x';
  } catch (e) {
    data.errors.push(`RPC: ${e.message}`);
  }
  if (explorer) {
    try {
      data.txs = await explorerTxs(explorer, a);
    } catch (e) {
      data.errors.push(`Explorer: ${e.message}`);
    }
  }
  return data;
}

// Pure scoring: 100 is private, 0 is fully exposed.
export function analyze(data) {
  const findings = [];
  const add = (penalty, title, detail, fix) => findings.push({ penalty, title, detail, fix });
  const a = data.address;

  if (data.nonce > 0) {
    add(15, 'Your public key is on-chain',
      `This address has sent ${data.nonce} transaction${data.nonce === 1 ? '' : 's'}. Each signature reveals the public key, which links your activity together and is the key a future quantum computer would attack.`,
      'Keep long-term savings in an address that has never sent a transaction.');
  }
  if (data.nonce > 50) {
    add(10, 'Heavy address reuse',
      'One address carries a long history, so one link to your identity exposes all of it.',
      'Use separate addresses for trading, savings and public activity.');
  }

  const txs = data.txs || [];
  if (txs.length) {
    const incoming = txs.filter((t) => t.to === a).sort((x, y) => String(x.time).localeCompare(String(y.time)));
    const first = incoming[0];
    if (first) {
      if (first.fromName) {
        add(25, `First funds came from ${first.fromName}`,
          'A labelled sender, such as an exchange, usually knows who you are. Your whole history traces back to that account.',
          'Fund private wallets through a fresh hop you control, and never reuse the exchange deposit route.');
      } else {
        add(10, 'Your funding wallet is visible',
          `The earliest funds came from ${first.from}. Anyone can follow that link to your other wallet.`,
          'Treat the funding wallet as part of the same identity.');
      }
    }
    const counts = new Map();
    const labelled = new Set();
    for (const t of txs) {
      const other = t.from === a ? t.to : t.from;
      const name = t.from === a ? t.toName : t.fromName;
      if (!other) continue;
      counts.set(other, (counts.get(other) || 0) + 1);
      if (name) labelled.add(name);
    }
    if (labelled.size) {
      add(Math.min(20, labelled.size * 5), `You interacted with ${labelled.size} labelled service${labelled.size === 1 ? '' : 's'}`,
        `${[...labelled].slice(0, 6).join(', ')}. Labelled services can tie on-chain activity to accounts and IP addresses.`,
        'Use a separate address for each service you do not trust with your identity.');
    }
    const top = [...counts.entries()].sort((x, y) => y[1] - x[1])[0];
    if (top && txs.length >= 5 && top[1] / txs.length > 0.5) {
      add(10, 'Most activity is with one address',
        `${top[0]} appears in ${top[1]} of ${txs.length} recent transactions, which clusters the two wallets together.`,
        'Avoid routing everything between the same pair of wallets.');
    }
  }

  const score = Math.max(0, 100 - findings.reduce((s, f) => s + f.penalty, 0));
  const grade = score >= 80 ? 'Quiet' : score >= 50 ? 'Visible' : 'Exposed';
  return { score, grade, findings, partial: data.errors?.length > 0 };
}
