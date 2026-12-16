// Stealth addresses, ERC-5564 scheme 1 (secp256k1 with view tags).
//
// A recipient publishes a meta-address: their spending and viewing public
// keys. A payer derives a fresh one-time address from it plus a random
// ephemeral key, pays that address, and announces the ephemeral public key.
// Only the recipient's viewing key can tell the payment is theirs, and only
// their spending key can move it. Nothing links two payments to each other.
//
// Same derivation as the ScopeLift reference SDK:
//   s_h  = keccak256(compressed(p_ephemeral * P_view))
//   view tag = s_h[0]
//   P_stealth = P_spend + s_h * G,  address = keccak256(P_stealth)[12:]
//   p_stealth = p_spend + s_h  (mod n)

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const { Point } = secp256k1;
const N = Point.Fn.ORDER;

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const bytes = (h) => {
  const s = h.startsWith('0x') ? h.slice(2) : h;
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('bad hex');
  return Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));
};
const toBig = (b) => BigInt(`0x${hex(b)}`);
const big32 = (n) => bytes(n.toString(16).padStart(64, '0'));

function addressOf(point) {
  const raw = point.toBytes(false).slice(1);
  return `0x${hex(keccak_256(raw).slice(12))}`;
}

/** New random keys and the meta-address to share. Keep both keys secret. */
export function generateKeys() {
  const spendingKey = secp256k1.utils.randomSecretKey();
  const viewingKey = secp256k1.utils.randomSecretKey();
  return keysFrom(`0x${hex(spendingKey)}`, `0x${hex(viewingKey)}`);
}

export function keysFrom(spendingKey, viewingKey) {
  const s = bytes(spendingKey), v = bytes(viewingKey);
  if (!secp256k1.utils.isValidSecretKey(s) || !secp256k1.utils.isValidSecretKey(v)) throw new Error('invalid key');
  const spendingPub = secp256k1.getPublicKey(s, true);
  const viewingPub = secp256k1.getPublicKey(v, true);
  return {
    spendingKey: `0x${hex(s)}`,
    viewingKey: `0x${hex(v)}`,
    spendingPubKey: `0x${hex(spendingPub)}`,
    viewingPubKey: `0x${hex(viewingPub)}`,
    metaAddress: `st:eth:0x${hex(spendingPub)}${hex(viewingPub)}`,
  };
}

/** Split and validate "st:eth:0x<spend 33 bytes><view 33 bytes>". */
export function parseMetaAddress(meta) {
  const m = /^st:eth:0x([0-9a-fA-F]{132})$/.exec(String(meta || '').trim());
  if (!m) throw new Error('meta-address must be st:eth:0x followed by 66 bytes');
  const spendingPubKey = `0x${m[1].slice(0, 66).toLowerCase()}`;
  const viewingPubKey = `0x${m[1].slice(66).toLowerCase()}`;
  Point.fromHex(spendingPubKey.slice(2)).assertValidity();
  Point.fromHex(viewingPubKey.slice(2)).assertValidity();
  return { spendingPubKey, viewingPubKey };
}

function hashedSecret(priv, pub) {
  return keccak_256(secp256k1.getSharedSecret(priv, pub, true));
}

/** Payer side: a fresh stealth address for a meta-address. */
export function computeStealthAddress(meta, ephemeralKey = secp256k1.utils.randomSecretKey()) {
  const { spendingPubKey, viewingPubKey } = parseMetaAddress(meta);
  const eph = typeof ephemeralKey === 'string' ? bytes(ephemeralKey) : ephemeralKey;
  const sh = hashedSecret(eph, bytes(viewingPubKey));
  const shN = toBig(sh) % N;
  if (shN === 0n) throw new Error('degenerate shared secret');
  const P = Point.fromHex(spendingPubKey.slice(2)).add(Point.BASE.multiply(shN));
  return {
    stealthAddress: addressOf(P),
    ephemeralPubKey: `0x${hex(secp256k1.getPublicKey(eph, true))}`,
    viewTag: `0x${hex(sh.slice(0, 1))}`,
  };
}

/** Recipient side: is this announcement ours? Checks the view tag first. */
export function isMine({ stealthAddress, ephemeralPubKey, viewTag }, viewingKey, spendingPubKey) {
  const sh = hashedSecret(bytes(viewingKey), bytes(ephemeralPubKey));
  if (viewTag != null && `0x${hex(sh.slice(0, 1))}` !== String(viewTag).toLowerCase().slice(0, 4)) return false;
  const shN = toBig(sh) % N;
  if (shN === 0n) return false;
  const P = Point.fromHex(String(spendingPubKey).replace(/^0x/, '')).add(Point.BASE.multiply(shN));
  return addressOf(P) === String(stealthAddress).toLowerCase();
}

/** Recipient side: the private key that controls a stealth address. */
export function stealthPrivateKey(spendingKey, viewingKey, ephemeralPubKey) {
  const sh = hashedSecret(bytes(viewingKey), bytes(ephemeralPubKey));
  const k = (toBig(bytes(spendingKey)) + toBig(sh)) % N;
  if (k === 0n) throw new Error('degenerate key');
  return `0x${hex(big32(k))}`;
}

/** Address of a private key, for checking a derived stealth key. */
export function addressOfKey(privateKey) {
  return addressOf(Point.BASE.multiply(toBig(bytes(privateKey))));
}

/** Decode an ERC-5564 Announcement log (from StealthPayout). */
export const ANNOUNCEMENT_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode('Announcement(uint256,address,address,bytes,bytes)')))}`;

export function decodeAnnouncement(log) {
  const word = (i) => log.data.slice(2 + i * 64, 2 + (i + 1) * 64);
  const dyn = (i) => {
    const off = Number(BigInt(`0x${word(i)}`)) * 2;
    const len = Number(BigInt(`0x${log.data.slice(2 + off, 2 + off + 64)}`)) * 2;
    return `0x${log.data.slice(2 + off + 64, 2 + off + 64 + len)}`;
  };
  const metadata = dyn(1);
  return {
    schemeId: BigInt(log.topics[1]),
    stealthAddress: `0x${log.topics[2].slice(26)}`,
    caller: `0x${log.topics[3].slice(26)}`,
    ephemeralPubKey: dyn(0),
    metadata,
    viewTag: metadata.slice(0, 4),
    txHash: log.transactionHash,
    blockNumber: log.blockNumber,
  };
}
