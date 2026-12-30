# Build from the repository root, which holds the lockfile and the workspace
# packages: docker build -f examples/11-production-deploy/Dockerfile .
FROM node:22-alpine
WORKDIR /app

# Enable corepack so pnpm matches the workspace version.
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/types packages/types
COPY packages/core packages/core
COPY packages/server packages/server
COPY packages/conformance packages/conformance
COPY examples/11-production-deploy/package.json examples/11-production-deploy/
RUN pnpm install --frozen-lockfile --filter glyph-production-template...

# keys.json is not copied: docker-compose.yml mounts it, so a rotation needs no rebuild.
ENV GLYPH_KEYS_FILE=/app/keys.json
COPY examples/11-production-deploy/server.ts examples/11-production-deploy/
RUN mkdir -p /app/audit

WORKDIR /app/examples/11-production-deploy
EXPOSE 3100
CMD ["pnpm", "exec", "tsx", "server.ts"]
