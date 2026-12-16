# Contributing

Bug reports, fixes and ideas are welcome.

## Reporting

- **Bugs and feature requests:** open an issue at https://github.com/SwornetAI/Sworn/issues. Say what you did, what you expected and what happened. Include the browser or Node version and, for a wrong answer, the receipt.
- **Security problems:** do not open a public issue. Follow [SECURITY.md](SECURITY.md).

We aim to answer new issues within a week.

## Changing code

1. Fork the repository and create a branch from `main`.
2. Run the project locally: `npm ci`, then `npm run serve`.
3. Make your change. Keep it focused: one fix or feature per pull request.
4. Add or update tests in `test/` for any new behaviour or fixed bug. A pull request that changes behaviour without a test will be asked for one.
5. Before opening the pull request, run:

   ```sh
   npm run check   # syntax check of every script
   npm test        # engine, server, chain, Arena, holder, ZK and property tests
   ```

   For changes in `contracts/`, also run `cd contracts && npx hardhat test solidity`. For changes to `engine/holders.js` or `engine/stealth.js`, rebuild the bundle with `node tools/build-vendor.mjs` and commit it.
6. Open a pull request against `main` and describe what changed and why. CI, CodeQL and Scorecard run on every pull request and must pass.

## Style

- Plain ES modules, no build step for the site. Code, comments and UI text are in English.
- Match the style of the file you are editing (2-space indent, single quotes, see `.editorconfig`).
- New runtime dependencies need a strong reason; pin exact versions.
- Comments explain why, not what.

## Releases

Each model release has a unique version (`0.1.0`, `0.2.0`, …) recorded in `dist/models/index.json` and tagged in git as `vX.Y.Z`. Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

By contributing you agree that your work is released under the [MIT License](LICENSE).
