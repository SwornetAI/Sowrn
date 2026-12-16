import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Identity } from '@semaphore-protocol/identity';
import { Group } from '@semaphore-protocol/group';
import { generateProof, verifyProof as referenceVerify } from '@semaphore-protocol/proof';
import { verifyProof, checkShape, semaphoreHash, PROOF_DEPTH, closeZk } from '../tools/zk.js';

after(closeZk);

const ARTIFACTS = { wasm: 'web/zk/semaphore-20.wasm', zkey: 'web/zk/semaphore-20.zkey' };

test('zk: server verifier agrees with Semaphore on a real depth-20 proof', { timeout: 120000 }, async () => {
  const ids = [new Identity('alice'), new Identity('bob'), new Identity('carol')];
  const group = new Group(ids.map((i) => i.commitment));
  const proof = await generateProof(ids[1], group, 1234n, 99n, PROOF_DEPTH, ARTIFACTS);
  assert.equal(checkShape(proof), null);
  assert.equal(await referenceVerify(proof), true);
  assert.equal(await verifyProof(proof), true);
  assert.equal(proof.merkleTreeRoot, group.root.toString());

  // Any change to a public signal breaks it.
  assert.equal(await verifyProof({ ...proof, message: '1235' }), false);
  assert.equal(await verifyProof({ ...proof, scope: '100' }), false);
  assert.equal(await verifyProof({ ...proof, nullifier: (BigInt(proof.nullifier) + 1n).toString() }), false);
  assert.equal(await verifyProof({ ...proof, merkleTreeDepth: 16 }), false);
  assert.equal(await verifyProof({ ...proof, points: proof.points.slice(0, 7) }), false);
});

test('zk: semaphoreHash matches keccak256(uint256) >> 8', () => {
  // keccak256(uint256(0)) = 0x290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563
  assert.equal(semaphoreHash(0n), 0x290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563n >> 8n);
});
