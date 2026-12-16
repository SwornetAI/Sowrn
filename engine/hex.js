// Hex and ABI-word helpers, shared by Node and the browser.

/** Hex string without its 0x prefix. */
export const strip0x = (h) => { const s = String(h); return s.startsWith('0x') ? s.slice(2) : s; };

/** Bytes as lower-case hex, no prefix. */
export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** A number or bigint as one 32-byte ABI word. */
export const uintWord = (v) => BigInt(v).toString(16).padStart(64, '0');

/** A hex value (bytes32, uint) left-padded to one 32-byte ABI word. */
export const hexWord = (h) => strip0x(h).padStart(64, '0');

/** An address as one 32-byte ABI word, lower case. */
export const addrWord = (a) => strip0x(a).toLowerCase().padStart(64, '0');
