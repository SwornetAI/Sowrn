import { defineConfig } from 'hardhat/config';

export default defineConfig({
  solidity: {
    version: '0.8.28',
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun' },
    // Semaphore's own contracts, deployed unchanged for the holder layer.
    npmFilesToBuild: [
      '@semaphore-protocol/contracts/Semaphore.sol',
      '@semaphore-protocol/contracts/base/SemaphoreVerifier.sol',
      'poseidon-solidity/PoseidonT3.sol',
    ],
  },
});
