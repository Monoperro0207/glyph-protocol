FROM node:22-alpine
WORKDIR /app

# Enable corepack so pnpm matches the workspace version.
RUN corepack enable

COPY package.json pnpm-lock.yaml* ./
RUN pnpm install --frozen-lockfile --prod=false

# keys.json is not copied: docker-compose.yml mounts it, so a rotation needs no rebuild.
COPY server.ts ./
RUN mkdir -p /app/audit

EXPOSE 3100
CMD ["pnpm", "exec", "tsx", "server.ts"]
