# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS base
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org
ENV PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH" \
    npm_config_registry="${NPM_CONFIG_REGISTRY}" \
    NEXT_TELEMETRY_DISABLED="1"
WORKDIR /app
RUN npm install --global pnpm@12.3.4 --no-audit --no-fund

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm lifecycle permissions are declared in pnpm-workspace.yaml; keep the
# install command identical to local CI so the image uses the same policy.
RUN pnpm install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG RAG_BASE_PATH
ENV RAG_BASE_PATH="${RAG_BASE_PATH}"
ENV NODE_ENV="production"
RUN pnpm build
RUN pnpm graph:control-worker:build
RUN pnpm search:index-worker:build
RUN pnpm ingestion:worker:build
RUN pnpm exec esbuild scripts/migrate-postgres.mjs --bundle --platform=node --format=esm --external:pg --outfile=.next/migrate-postgres.mjs \
  && mv .next/migrate-postgres.mjs scripts/migrate-postgres.mjs

FROM base AS runner
ARG RAG_BASE_PATH=/rag-system
ENV NODE_ENV="production" \
    HOSTNAME="0.0.0.0" \
    PORT="3000" \
    RAG_BASE_PATH="${RAG_BASE_PATH}" \
    RAG_RUNTIME_ENV_SOURCE="process" \
    RAG_RUNTIME_SERVER="/app/server.js"

RUN groupadd --system --gid 1001 nodejs \
  && useradd --system --uid 1001 --gid nodejs nextjs

COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/.next/graph-control-worker.cjs ./graph-control-worker.cjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/elasticsearch-index-worker.cjs ./elasticsearch-index-worker.cjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/ingestion-worker.cjs ./ingestion-worker.cjs
COPY --from=builder --chown=nextjs:nodejs /app/db/postgres ./db/postgres
COPY --from=builder --chown=nextjs:nodejs /app/scripts/migrate-postgres.mjs ./scripts/migrate-postgres.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/backfill-local-postgres.mjs ./scripts/backfill-local-postgres.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/verify-postgres-runtime.mjs ./scripts/verify-postgres-runtime.mjs
RUN node --input-type=module -e "await import('/app/scripts/migrate-postgres.mjs'); await import('/app/scripts/backfill-local-postgres.mjs'); await import('/app/scripts/verify-postgres-runtime.mjs');"
COPY --from=builder --chown=nextjs:nodejs /app/deploy/songuu/run-rag-system.cjs ./run-rag-system.cjs
RUN mkdir -p /app/uploads /app/reasoning-uploads /app/adaptive-rag-uploads \
  && chown -R nextjs:nodejs /app/uploads /app/reasoning-uploads /app/adaptive-rag-uploads

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "const port=process.env.PORT||3000; const base=process.env.RAG_BASE_PATH||''; (async()=>{for(const path of [...new Set([base+'/api/health/live','/api/health/live'])]){try{if((await fetch('http://127.0.0.1:' + port + path, {signal:AbortSignal.timeout(4000)})).ok)process.exit(0)}catch{}}process.exit(1)})()"

CMD ["node", "run-rag-system.cjs"]
