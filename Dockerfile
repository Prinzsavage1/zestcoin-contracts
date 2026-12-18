# ZestCoin airdrop prover (internal service; holds no keys)
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY zestc-core.js airdrop-core.js airdrop-tree.js prover-core.js prover-server.js ./
COPY contracts/*.compiled.json ./contracts/
RUN mkdir -p /data/prover && chown node:node /data/prover
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--max-old-space-size=1536", "prover-server.js"]
