// Writes dist/chain.json, the small public pointer the app uses to find Seed
// on chain: contract addresses and, per model, the block range of its pieces.
// Built from the deploy record in dist/deployments/<chainId>.json.
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const CHAIN_ID = Number(process.env.CHAIN_ID || 4663);
const root = new URL('../', import.meta.url);
const rec = JSON.parse(await readFile(new URL(`dist/deployments/${CHAIN_ID}.json`, root), 'utf8'));
if (!rec.registered) throw new Error('Deploy record has no registered version yet.');

const latestId = rec.registered.modelId;
// Txs from before model ids were recorded belong to the first release.
const firstId = (rec.history?.[0] || rec.registered).modelId;
const publishBlocks = rec.txs.filter((t) => t.label.startsWith('publish') && (t.modelId || firstId) === latestId).map((t) => t.block);
const previous = existsSync(new URL('dist/chain.json', root)) ? JSON.parse(await readFile(new URL('dist/chain.json', root), 'utf8')) : null;
const register = rec.txs.find((t) => t.hash === rec.registered.tx);
const config = {
  chainId: CHAIN_ID,
  name: 'Robinhood Chain',
  rpc: 'https://rpc.mainnet.chain.robinhood.com',
  explorer: 'https://robinhoodchain.blockscout.com',
  publisher: rec.deployer,
  contracts: rec.contracts,
  latest: rec.registered.modelId,
  models: {
    ...(previous?.chainId === CHAIN_ID ? previous.models : {}),
    [rec.registered.modelId]: {
      version: rec.registered.version,
      fromBlock: Math.min(...publishBlocks),
      toBlock: Math.max(...publishBlocks),
      registeredAt: register?.block ?? null,
      registerTx: rec.registered.tx,
      parent: rec.registered.parent ?? null,
    },
  },
};
await writeFile(new URL('dist/chain.json', root), `${JSON.stringify(config, null, 2)}\n`);
console.log(`dist/chain.json: ${rec.registered.version} ${rec.registered.modelId.slice(0, 16)}… blocks ${config.models[config.latest].fromBlock}-${config.models[config.latest].toBlock}`);
