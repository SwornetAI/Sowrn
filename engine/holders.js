// Holder layer helpers shared by the browser and the server: Semaphore group
// reconstruction from chain logs, the exact scopes and messages CanonVote
// checks, holder-pass scopes, and identity derivation.

import { keccak_256 } from '@noble/hashes/sha3.js';

const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h);
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const addrWord = (a) => strip(a).toLowerCase().padStart(64, '0');
const kHex = (h) => `0x${hex(keccak_256(Uint8Array.from(strip(h).match(/../g) || [], (x) => parseInt(x, 16))))}`;
export const keccakText = (s) => `0x${hex(keccak_256(enc.encode(s)))}`;
const strTail = (s) => {
  const b = enc.encode(s);
  const pad = Math.ceil(b.length / 32) * 32;
  return word(b.length) + hex(b).padEnd(pad * 2, '0');
};

// ---- Semaphore group events (v4) ----
export const TOPICS = {
  MemberAdded: keccakText('MemberAdded(uint256,uint256,uint256,uint256)'),
  MembersAdded: keccakText('MembersAdded(uint256,uint256,uint256[],uint256)'),
  MemberUpdated: keccakText('MemberUpdated(uint256,uint256,uint256,uint256,uint256)'),
  MemberRemoved: keccakText('MemberRemoved(uint256,uint256,uint256,uint256)'),
};

/**
 * Replay a group's membership from Semaphore logs (any order). Returns the
 * leaves in index order, with 0n where a member was removed, which is how
 * LeanIMT stores a removal; feed them to `new Group(leaves)`.
 * With `untilRoot`, stops at the change that produced that Merkle root, which
 * gives the group as it was when CanonVote pinned a round's root.
 */
export function groupLeaves(logs, groupId, untilRoot = null) {
  const gid = word(groupId);
  const sorted = logs
    .filter((l) => strip(l.topics[1] || '') === gid)
    .sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
  const leaves = [];
  for (const l of sorted) {
    const d = strip(l.data);
    const w = (i) => BigInt(`0x${d.slice(i * 64, (i + 1) * 64)}`);
    const t = l.topics[0];
    let root;
    if (t === TOPICS.MemberAdded) {
      // indexed: groupId; data: index, identityCommitment, merkleTreeRoot
      leaves[Number(w(0))] = w(1);
      root = w(2);
    } else if (t === TOPICS.MembersAdded) {
      // data: startIndex, offset(commitments), merkleTreeRoot, [len, ...]
      const start = Number(w(0));
      const off = Number(w(1)) / 32;
      const n = Number(w(off));
      for (let i = 0; i < n; i++) leaves[start + i] = w(off + 1 + i);
      root = w(2);
    } else if (t === TOPICS.MemberUpdated) {
      // data: index, identityCommitment, newIdentityCommitment, merkleTreeRoot
      leaves[Number(w(0))] = w(2);
      root = w(3);
    } else if (t === TOPICS.MemberRemoved) {
      // data: index, identityCommitment, merkleTreeRoot
      leaves[Number(w(0))] = 0n;
      root = w(2);
    }
    if (untilRoot !== null && root === BigInt(untilRoot)) return checked(leaves);
  }
  if (untilRoot !== null) throw new Error('no group change produced that root');
  return checked(leaves);
}

function checked(leaves) {
  for (let i = 0; i < leaves.length; i++) if (leaves[i] === undefined) throw new Error(`group log gap at index ${i}`);
  return leaves.slice();
}

// ---- CanonVote encodings (must match the contract byte for byte) ----

/** keccak256(abi.encode(chainid, address(this), action, round)) */
export function voteScope(chainId, canonVote, action, round) {
  const head = word(chainId) + addrWord(canonVote) + word(128) + word(round);
  return BigInt(kHex(head + strTail(action)));
}

/** keccak256(abi.encode(contentHash, uri, title)) */
export function proposalMessage(contentHash, uri, title) {
  const uriTail = strTail(uri);
  const head = strip(contentHash).padStart(64, '0') + word(96) + word(96 + uriTail.length / 2);
  return BigInt(kHex(head + uriTail + strTail(title)));
}

/** keccak256(abi.encode(uint64 ballot, bytes32 contentHash)) */
export function proposalId(ballot, contentHash) {
  return BigInt(kHex(word(ballot) + strip(contentHash).padStart(64, '0')));
}

/** Round number of CanonVote at a unix time (seconds). */
export function roundAt(start, roundLength, t) {
  return t < start ? -1 : Math.floor((t - start) / roundLength);
}

// ---- holder pass (off-chain proof, checked by the Seed server) ----

/** Scope of a day's holder pass: one nullifier per identity per UTC day. */
export function passScope(chainId, seedLock, day) {
  return BigInt(keccakText(`seed-holder-pass|${chainId}|${strip(seedLock).toLowerCase()}|${day}`));
}

/** Message binding a pass to one Grow/Arena session. */
export function passMessage(session) {
  return BigInt(keccakText(`seed-session|${session}`));
}

export const utcDay = (ms = Date.now()) => Math.floor(ms / 86400000);

// ---- identities ----

/** What the wallet signs to derive holder identities. Never sent anywhere. */
export function identityMessage(chainId, seedLock) {
  return `Seed holder identity v1\nchain ${chainId}\nlock ${strip(seedLock).toLowerCase()}\n\nSigning this creates your private voting keys on this device. It costs nothing and sends no transaction. Never sign it on any other site.`;
}

/** Secret for identity i of a wallet signature; pass to `new Identity(...)`. */
export function identitySecret(signature, i) {
  return keccakText(`seed-identity|${strip(signature).toLowerCase()}|${i}`);
}

// ---- CanonVote calldata (relayer and wallet both use these) ----
const PROOF_TUPLE = '(uint256,uint256,uint256,uint256,uint256,uint256[8])';
export const SELECTORS = {
  propose: keccakText(`propose(bytes32,string,string,${PROOF_TUPLE})`).slice(0, 10),
  vote: keccakText(`vote(uint256,${PROOF_TUPLE})`).slice(0, 10),
  getMerkleTreeRoot: keccakText('getMerkleTreeRoot(uint256)').slice(0, 10),
  proposals: keccakText('proposals(uint256)').slice(0, 10),
  ballot: keccakText('ballot(uint64)').slice(0, 10),
};

const proofWords = (p) => word(p.merkleTreeDepth) + word(p.merkleTreeRoot) + word(p.nullifier) + word(p.message) + word(p.scope) + p.points.map(word).join('');

export function proposeCalldata(contentHash, uri, title, proof) {
  const uriTail = strTail(uri);
  const head = strip(contentHash).padStart(64, '0') + word(16 * 32) + word(16 * 32 + uriTail.length / 2) + proofWords(proof);
  return `${SELECTORS.propose}${head}${uriTail}${strTail(title)}`;
}

export function voteCalldata(id, proof) {
  return `${SELECTORS.vote}${word(id)}${proofWords(proof)}`;
}
