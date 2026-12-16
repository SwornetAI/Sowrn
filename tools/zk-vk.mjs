// Dev tool: export the Groth16 verification key of the pinned depth-20
// Semaphore zkey (web/zk/semaphore-20.zkey) to tools/semaphore-20.vk.json,
// which the server uses to check holder passes without the full Semaphore
// libraries. Run once after changing the artifacts.
import { writeFile } from 'node:fs/promises';
import { zKey } from 'snarkjs';

const vk = await zKey.exportVerificationKey('web/zk/semaphore-20.zkey');
await writeFile('tools/semaphore-20.vk.json', `${JSON.stringify(vk)}\n`);
console.log(`wrote tools/semaphore-20.vk.json (nPublic ${vk.nPublic})`);
process.exit(0);
