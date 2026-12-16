// ABI encoding for the three Seed contracts, by hand (no library).
// Shared by the operator deploy page and its tests.

export const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h);
export const word = (h) => strip(h).padStart(64, '0');
export const num = (n) => BigInt(n).toString(16).padStart(64, '0');
export const bytesHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

/** Length word plus right-padded data, for a dynamic `bytes` or `string`. */
export function dyn(u8) {
  const h = bytesHex(u8);
  return num(u8.length) + h.padEnd(Math.ceil(h.length / 64) * 64, '0');
}

/** SeedArchive.publish(bytes32 manifest, uint32 index, bytes data) */
export const publishData = (C, manifestId, index, u8) =>
  `0x${strip(C.SeedArchive.selectors.publish)}${word(manifestId)}${num(index)}${num(0x60)}${dyn(u8)}`;

/** SeedRegistry.register(bytes32 manifest, bytes32 parent, string uri) */
export const registerData = (C, manifestId, parent, uri) =>
  `0x${strip(C.SeedRegistry.selectors.register)}${word(manifestId)}${word(parent)}${num(0x60)}${dyn(new TextEncoder().encode(uri))}`;

/** SeedRegistry constructor(address publisher) appended to creation code. */
export const registryCreation = (C, publisher) => `0x${strip(C.SeedRegistry.bytecode)}${word(publisher.toLowerCase())}`;
