// Hex and ABI-word helpers, shared by Node and the browser.

/** Hex string without its 0x prefix. */
export const strip0x = (h) => { const s = String(h); return s.startsWith('0x') ? s.slice(2) : s; };

const DIGITS = new TextEncoder().encode('0123456789abcdef');
const ascii = new TextDecoder();

/** Bytes as lower-case hex, no prefix. Writes into one flat buffer, so a
 *  64 KB weight piece costs one allocation, not a string per byte. */
export function toHex(bytes) {
  const out = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    out[2 * i] = DIGITS[bytes[i] >> 4];
    out[2 * i + 1] = DIGITS[bytes[i] & 15];
  }
  return ascii.decode(out);
}

/** A number or bigint as one 32-byte ABI word. */
export const uintWord = (v) => BigInt(v).toString(16).padStart(64, '0');

/** A hex value (bytes32, uint) left-padded to one 32-byte ABI word. */
export const hexWord = (h) => strip0x(h).padStart(64, '0');

/** An address as one 32-byte ABI word, lower case. */
export const addrWord = (a) => strip0x(a).toLowerCase().padStart(64, '0');
