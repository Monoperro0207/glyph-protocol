# 11 — Production deployment template

A minimal but realistic Glyph server deployment with everything the
production checklist asks for:

- Stable `keyPair` loaded from environment.
- Persisted `KeyRegistry` (`keys.json`), published at `GET /keys` so that
  rotations and revocations reach clients (RFC-0001).
- Bearer-token auth on every endpoint except `/health`.
- Fixed-window rate limit.
- Persistent audit log via `onCall` — every signed receipt appended to
  `/app/audit/receipts.jsonl`.
- Docker image + docker-compose with a Caddy reverse-proxy terminating
  TLS.
- Conformance JSON badge committed to `report.json` after each deploy.

For the agent-loop integration story (DeepSeek + MCP bridge + Python
cross-language test) see [`examples/05-hermes-integration`](../05-hermes-integration/).

## Layout

```
server.ts             # the Glyph server with production hardening
Dockerfile            # builds the server image, from the repository root
Dockerfile.dockerignore  # keeps .git, .env files and keys out of the build
docker-compose.yml    # server + Caddy edge with TLS
Caddyfile             # reverse-proxy config
.env.example          # required environment variables
keys.json             # key registry, created by `glyph keys init` (no secrets)
report.json           # last conformance report (regenerate after deploy)
```

## Quickstart (local)

```bash
cp .env.example .env
# create keys.json and glyph.key (see "Keys" below), then fill in
# GLYPH_PUBLIC_KEY, GLYPH_PRIVATE_KEY and GLYPH_AUTH_TOKEN

docker compose up --build

# In another shell, with GLYPH_AUTH_TOKEN set to the same value, verify it.
# Port 3100 is published on this machine only; Caddy serves 80 and 443.
curl http://localhost:3100/health
pnpm exec tsx ../../packages/conformance/src/cli.ts http://localhost:3100 \
  --level production \
  --fixture-echo conformance-echo \
  --fixture-requires-confirmation conformance-requires-confirmation \
  --fixture-slow conformance-slow \
  --fixture-invalid-output conformance-invalid-output \
  --auth-token "$GLYPH_AUTH_TOKEN" \
  --output report.json --markdown report.md
```

The image installs the workspace packages (`workspace:*`) from the repository's
lockfile, so its build context is the repository root. To build it without
compose, run this from there:

```bash
docker build -f examples/11-production-deploy/Dockerfile -t glyph-production .
```

To use this template outside the repository, replace the `workspace:*` versions
in `package.json` with published ones, commit your own lockfile, and adapt the
paths in `Dockerfile`, `Dockerfile.dockerignore` and `docker-compose.yml`.

## Keys

The deployment needs a stable keypair and the registry that lists it. Create
both once, with the CLI (`glyph` comes with `@glyphp/cli`; inside this
repository run `pnpm exec tsx ../../packages/cli/src/cli.ts` instead):

```bash
glyph keys init --file keys.json --server-id my-server --private-key-out glyph.key
```

- `keys.json` is the public key registry. It holds no secrets: keep it with the
  deployment. `docker-compose.yml` mounts it read-only.
- `glyph.key` is the private key. Store its content as `GLYPH_PRIVATE_KEY` in
  your platform's secret manager (AWS Secrets Manager, GCP Secret Manager,
  Vault, Doppler) and load it at boot — never bake it into the image or commit
  it.

The server publishes `keys.json` as it is, and refuses to start if the file is
missing or its active key is not `GLYPH_PUBLIC_KEY`. Do not recreate it:
clients remember the registry and reject one that does not extend it.

## Rotation

```bash
glyph keys rotate --file keys.json \
  --previous-private-key-file glyph.key --private-key-out glyph-new.key
```

Then set `GLYPH_PUBLIC_KEY` and `GLYPH_PRIVATE_KEY` to the new pair and
recreate the server: `docker compose up -d --force-recreate glyph`. The server
reads `keys.json` once, so restart it after `glyph keys revoke` too. Cards
signed by the old key continue to verify until its `validUntil` window expires.

## Why this layout

Everything here maps to a line in
[`docs/deployment.md`](../../docs/deployment.md). Treat that doc as the
spec and this example as a worked solution — both are kept in sync.
