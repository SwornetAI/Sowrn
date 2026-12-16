// Holder proofs on the server: verify a Semaphore v4 proof against the
// pinned depth-20 verification key, without the full Semaphore libraries.
//
// A proof says "some member of the SeedLock holder group signed off on
// `message` under `scope`" and reveals a nullifier unique to (identity,
// scope). It never says which member.

import { readFileSync } from 'node:fs';
import { groth16 } from 'snarkjs';
import { keccak_256 } from '@noble/hashes/sha3.js';

export const PROOF_DEPTH = 20;
const VK = JSON.parse(readFileSync(new URL('./semaphore-20.vk.json', import.meta.url), 'utf8'));
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

const toBytes32 = (x) => {
  const hex = BigInt(x).toString(16).padStart(64, '0');
  if (hex.length > 64) throw new Error('value exceeds 32 bytes');
  return Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
};

/** Semaphore's hash for message and scope: keccak256(uint256) >> 8. */
export function semaphoreHash(x) {
  const h = keccak_256(toBytes32(x));
  return BigInt(`0x${Buffer.from(h).toString('hex')}`) >> 8n;
}

/** keccak256 of a UTF-8 string as a uint256, used to build scopes and messages. */
export function keccakText(s) {
  return BigInt(`0x${Buffer.from(keccak_256(new TextEncoder().encode(s))).toString('hex')}`);
}

const isUint = (v) => typeof v === 'string' && /^[0-9]{1,78}$/.test(v) && BigInt(v) < 2n ** 256n;

/** Shape check; returns an error string or null. */
export function checkShape(p) {
  if (!p || typeof p !== 'object') return 'proof must be an object';
  if (p.merkleTreeDepth !== PROOF_DEPTH) return `proof depth must be ${PROOF_DEPTH}`;
  for (const k of ['merkleTreeRoot', 'nullifier', 'message', 'scope']) if (!isUint(p[k])) return `proof.${k} must be a decimal uint256 string`;
  if (BigInt(p.merkleTreeRoot) >= FIELD || BigInt(p.nullifier) >= FIELD) return 'proof value outside the field';
  if (!Array.isArray(p.points) || p.points.length !== 8 || !p.points.every((x) => isUint(x) && BigInt(x) < FIELD)) return 'proof.points must be 8 field elements';
  return null;
}

/** True when the Groth16 proof is valid for its public signals. */
export async function verifyProof(p) {
  if (checkShape(p)) return false;
  const pt = p.points;
  const proof = {
    pi_a: [pt[0], pt[1], '1'],
    pi_b: [[pt[3], pt[2]], [pt[5], pt[4]], ['1', '0']],
    pi_c: [pt[6], pt[7], '1'],
    protocol: 'groth16',
    curve: 'bn128',
  };
  const signals = [p.merkleTreeRoot, p.nullifier, semaphoreHash(p.message).toString(), semaphoreHash(p.scope).toString()];
  try { return await groth16.verify(VK, signals, proof); } catch { return false; }
}

/** Stop snarkjs's curve worker threads (they keep a process alive). */
export async function closeZk() {
  if (globalThis.curve_bn128) { await globalThis.curve_bn128.terminate(); delete globalThis.curve_bn128; }
}
