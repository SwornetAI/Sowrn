# Seed public server: static app, Grok second opinion, Grow coordinator.
# Runtime npm dependencies (pinned in package-lock.json): micro-eth-signer for x402
# settlement and relaying, snarkjs and @noble for holder proofs and stealth payouts.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
WORKDIR /app
ENV NODE_ENV=production PUBLIC=1 TRUST_PROXY=1 HOST=0.0.0.0 PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY engine ./engine
COPY web ./web
COPY train/train.js ./train/train.js
COPY tools/serve.js tools/seed-runner.js tools/grow.js tools/grow-check.js tools/x402.js tools/arena.js tools/holders.js tools/zk.js tools/semaphore-20.vk.json tools/payout.js tools/x402-pay.mjs ./tools/
COPY dist ./dist
RUN rm -rf dist/deployments && mkdir -p data && chown node:node data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "tools/serve.js"]
