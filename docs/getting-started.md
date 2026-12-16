# Getting started

Evaluate Protorip Registry Server locally with Docker and the `buf` CLI, then move to an object-storage bucket for production.

## Runtimes and prerequisites

| Deployment      | Requirements                                                                                                                                             |
| :-------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker          | Docker, `curl` (optional, for health checks), and either an S3/R2/GCS bucket or a local volume at `/data`. The image includes Bun.                       |
| Direct server   | Node.js 24 or later (24.16+ for Puddle with `node:sqlite`), or Bun 1.4.5 or later.                                                                       |
| Embedded server | Node.js 24 or later with `@protorip/registry-server/node` (24.16+ for `puddle()`), or Bun 1.4.5 or later with `@protorip/registry-server/bun`.           |
| Client          | [Buf CLI](https://buf.build/docs/installation) 1.32.0 through 1.75.0 to push, pull, and manage modules.                                                  |

## Local evaluation

Run Docker and the `buf` CLI on the same machine.

### 1. Pull the image

```sh
docker pull ghcr.io/protorip/registry-server:latest
# To build from source instead: docker build -t ghcr.io/protorip/registry-server:latest .
```

### 2. Generate an operator token

```sh
docker run --rm --entrypoint bun ghcr.io/protorip/registry-server:latest \
  /registry/dist/tools/tokens.mjs --name operator

# Give the first line (the client secret) to Buf.
export REGISTRY_TOKEN='<line-1-psr-secret>'
# Give the second line (the hashed entry) to the server.
export REGISTRY_TOKENS='<line-2-operator-sha256-entry>'
```

### 3. Start the registry

When neither `S3_BUCKET` nor `GCS_BUCKET` is set, the container stores SQLite metadata and module blobs in `/data`.

```sh
# Bind to loopback. The server runs migrations on startup.
docker run -d --name protorip-registry-eval \
  -p 127.0.0.1:8080:8080 \
  -v protorip-registry-eval-data:/data \
  -e TOKENS="$REGISTRY_TOKENS" \
  ghcr.io/protorip/registry-server:latest

# Expect HTTP 200 when SQLite responds, or 503 if it fails or the server is shutting down.
curl --fail http://127.0.0.1:8080/healthz
```

### 4. Connect with the `buf` CLI

```sh
# Allow plain HTTP in a separate Buf configuration for this local test.
mkdir -p .tmp-buf
cat > .tmp-buf/config.yaml <<'EOF'
version: v1
tls:
  use: "false"
EOF

# Requires Buf 1.46.0 or later.
BUF_CONFIG_DIR=.tmp-buf BUF_TOKEN="${REGISTRY_TOKEN}@127.0.0.1:8080" \
  buf registry whoami 127.0.0.1:8080

BUF_CONFIG_DIR=.tmp-buf BUF_TOKEN="${REGISTRY_TOKEN}@127.0.0.1:8080" \
  buf registry module create 127.0.0.1:8080/team/widgets
```

To push a module, set its `name` in `buf.yaml` to match the registry host (for example, `127.0.0.1:8080/team/widgets`). See [Buf module configuration](https://buf.build/docs/configuration/v2/buf-yaml/) for `buf.yaml` details.

### 5. Use a public dependency (optional)

Enable [cached upstream proxying](./upstream-proxying.md) to proxy and cache allowlisted public modules on demand. For offline or strict-egress environments, seed dependencies explicitly with the bundled mirror tool instead:

```sh
docker run --rm --network host --entrypoint bun \
  -e BUF_TOKEN="${REGISTRY_TOKEN}@127.0.0.1:8080" \
  ghcr.io/protorip/registry-server:latest \
  /registry/dist/tools/mirror.mjs \
  --from protos.rip/googleapis/googleapis \
  --to http://127.0.0.1:8080
```

### 6. Clean up

When you finish evaluating, remove the temporary config, container, and volume:

```sh
rm -rf .tmp-buf
docker stop protorip-registry-eval
docker rm protorip-registry-eval
docker volume rm protorip-registry-eval-data
```

## Next steps

- Deploy to S3, Cloudflare R2, or Google Cloud Storage in [Deployment](./deployment.md).
- Mount the registry inside a Node.js or Bun service in [Embedding](./embedding.md).
- Proxy and cache allowlisted public modules on demand in [Cached upstream proxying](./upstream-proxying.md).
- Seed dependencies explicitly or migrate scopes in [Mirroring](./mirroring.md).
- Look up every environment variable and token format in [Configuration](./configuration.md).
