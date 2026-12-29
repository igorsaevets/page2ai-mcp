# syntax=docker/dockerfile:1
# The hosted Page2AI MCP endpoint as one long-lived Node process (server.mts), for a container host.
# Build context: this folder as git has it (git archive <sha>:remote), never a working copy: a local
# .env file or .vercel/ folder must not reach a build.
# Node 24, pinned by the index digest of node:24.24.0-alpine, the 2026-12-07 security release (nodejs.org/dist
# index.json; the digest read from Docker Hub and from the registry itself on 2026-12-26). Until 2026-12-26 it was
# 24.22.2, two security releases behind (24.22.3, 24.24.0). Not the Vercel function's major any more: since
# 2026-10-29 Vercel builds on Node 26 when engines.node allows it, as remote/package.json's ">=20.18.1" does
# (.github/workflows/ci.yml, job remote, tests both).
ARG NODE_IMAGE=node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE}
WORKDIR /app
# Container defaults (non-secret): fetch only the web ports; no 30 s platform stop, so the schema's own
# 60 s maximum applies (the ceiling in front is Cloudflare's 125 s); refuse to start without the
# server's own address in PAGE2AI_EXTRA_BLOCKED_IPS, which the deployment sets (never in code or git).
ENV NODE_ENV=production \
    PORT=3000 \
    PAGE2AI_ALLOWED_PORTS=80,443 \
    PAGE2AI_MAX_TIMEOUT_MS=60000 \
    PAGE2AI_REQUIRE_BLOCKED_IPS=1
# Code and dependencies stay root-owned: the process can read them, not change them.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.mts ./
COPY api ./api
COPY lib ./lib
COPY public ./public
COPY hosted ./hosted
# The log store's directory (BL-121, lib/log-store.mts), the server's own: a named volume mounted here starts as a copy
# of it, owner and mode included, so the server can append. With nothing mounted the server leaves it unused.
RUN mkdir -p /app/log-store && chown node:node /app/log-store && chmod 700 /app/log-store
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mts"]
