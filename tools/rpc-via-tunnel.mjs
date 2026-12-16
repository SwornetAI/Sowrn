// Preload for scripts that talk to Robinhood Chain from a network that blocks
// its RPC: resolves rpc.mainnet.chain.robinhood.com to 127.0.0.1, where an SSH
// tunnel (ssh -L 18545:rpc.mainnet.chain.robinhood.com:443 vps) forwards the
// TCP connection. TLS still runs end to end with the real hostname and its
// certificate, so the tunnel host only sees encrypted bytes.
//   RPC=https://rpc.mainnet.chain.robinhood.com:18545 node --import ./tools/rpc-via-tunnel.mjs script.mjs
import dns from 'node:dns';
const HOST = 'rpc.mainnet.chain.robinhood.com';
const orig = dns.lookup;
dns.lookup = function lookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  if (hostname === HOST) {
    if (options && options.all) return process.nextTick(cb, null, [{ address: '127.0.0.1', family: 4 }]);
    return process.nextTick(cb, null, '127.0.0.1', 4);
  }
  return orig.call(dns, hostname, options, cb);
};
