FROM node:22-bookworm-slim AS audio-base
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

FROM audio-base AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY config/shop-policy.json ./config/shop-policy.json
COPY prompts ./prompts
RUN npm run build

FROM build AS checks
COPY tsconfig.check.json ./
COPY tests ./tests
COPY scripts ./scripts
COPY public ./public
RUN npm run check && npm test

FROM build AS runtime-deps
RUN npm prune --omit=dev

FROM audio-base AS runtime
ENV NODE_ENV=production PORT=3041 ENHANCED_DATA_DIR=/app/data
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/config ./config
COPY --from=build /app/prompts ./prompts
COPY public ./public
RUN install -d -m 700 -o node -g node /app/data
USER node
EXPOSE 3041
HEALTHCHECK --interval=15s --timeout=5s --start-period=8s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health',{signal:AbortSignal.timeout(3500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
