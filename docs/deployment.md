# Deployment

Use the published `ghcr.io/protorip/registry-server` image, or build the image from source and push it to your container registry. [Generate a token](./getting-started.md#2-generate-an-operator-token) and pass its hashed entry in `TOKENS` (or see [Configuration](./configuration.md#token-configuration-format) for file-based tokens).

## Object storage (recommended)

When you configure `S3_BUCKET` or `GCS_BUCKET`, Protorip Registry Server stores both module blobs and the registry metadata database (`_meta/registry.db`) in that bucket using [Puddle](https://puddledb.dev). No persistent volume or separate database server is required.

### AWS S3

Create the bucket first. On ECS, EKS, or EC2 with an IAM role, omit `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` so the AWS SDK uses its standard credential chain.

```sh
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e S3_BUCKET=my-registry \
  -e S3_REGION=us-east-1 \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_SESSION_TOKEN \
  ghcr.io/protorip/registry-server:latest
```

### Cloudflare R2

Point `S3_ENDPOINT` at your account's R2 endpoint and set `S3_REGION=auto`:

```sh
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e S3_BUCKET=my-registry \
  -e S3_REGION=auto \
  -e S3_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" \
  -e AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
  -e AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
  ghcr.io/protorip/registry-server:latest
```

For other S3-compatible stores that enforce conditional `PutObject` preconditions (`If-Match` and `If-None-Match`), set `S3_ENDPOINT` and, if required by your provider, `S3_FORCE_PATH_STYLE=true`.

### Google Cloud Storage and Cloud Run

Set `GCS_BUCKET` to use the native GCS JSON API for both module blobs and SQLite metadata. On Cloud Run, GKE, and GCE, credentials resolve automatically from the GCP metadata server with no HMAC keys required. Outside GCP, set `GOOGLE_APPLICATION_CREDENTIALS`, `GCS_CREDENTIALS_FILE`, or `GCS_SERVICE_ACCOUNT_JSON`.

```sh
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e GCS_BUCKET=my-registry \
  ghcr.io/protorip/registry-server:latest
```

Do not point `S3_ENDPOINT` at `https://storage.googleapis.com` for Puddle; GCS's S3 interoperability XML endpoint does not enforce S3 `If-Match` preconditions. Use `GCS_BUCKET` (and `DB_BACKEND=gcs` if explicit) instead.

### Separate database bucket or custom key

By default, SQLite lives at `_meta/registry.db` inside your blob bucket (under `S3_PREFIX` or `GCS_PREFIX` if set). Set `DB_BUCKET` to isolate the SQLite database in its own bucket (for example, to configure Object Versioning, lifecycle retention, or IAM policies separately from module blobs), and optionally set `DB_KEY` to change the object path:

```sh
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e S3_BUCKET=my-registry-blobs \
  -e S3_REGION=us-east-1 \
  -e DB_BUCKET=my-registry-db \
  -e DB_KEY=registry.db \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
  ghcr.io/protorip/registry-server:latest
```

When `DB_BUCKET` differs from the blob bucket, the database does not inherit `S3_PREFIX` or `GCS_PREFIX`.

### Consistency, scaling, and container defaults

Multiple stateless containers (such as rolling deploys or Cloud Run autoscaling) can share the same bucket safely. Choose a Puddle 0.4.0 preset with `DB_CONSISTENCY` to match your read freshness and write topology:

| `DB_CONSISTENCY` | Behavior | Tradeoffs |
| :--- | :--- | :--- |
| `cached-reads` (default) | `cachedReads({ readMode: "swr" })`: 15-second local cache with background refresh and immediate conditional-`PUT` writes. | Same-instance writes are visible immediately; other instances see remote changes within 15 seconds. `/healthz` stays local. |
| `strong` | Leaves Puddle's freshness defaults (`maxStalenessMs: 0`, `readMode: "revalidate"`), checking the bucket before each read. | Immediate cross-instance visibility, at the cost of a bucket `HEAD` check on reads and on `/healthz`. Set `HEALTHCHECK_DB=false` to keep `/healthz` from checking the bucket while still returning `503` during shutdown. |
| `single-writer` | `singleWriter()`: disables automatic freshness checks, buffers writes in memory (1-second flush interval), and holds a 30-second writer lease. | Higher write throughput for a single writer. Unflushed writes in the 1-second buffer can be lost on an abrupt crash; send `SIGTERM` for graceful flush and lease release. A competing writer fails to start with `LeaseHeldError` if the lease stays held past the 10-second acquisition timeout. If a running writer loses its lease, it shuts down with exit code `1`. |
| `read-only` | `readOnly({ maxStalenessMs: 15_000, readMode: "swr" })`: serves cached reads with background refresh and rejects writes. | Useful for read replicas. Run migrations from a writable instance; `migrate.mjs` refuses to run with `DB_CONSISTENCY=read-only`. |

In all modes, working copies stay in memory (`disk: false`) with a 64 MiB default snapshot limit and structured JSON size warnings at 80%. Write modes with immediate commits (`cached-reads` and `strong`) use group commit and jittered retries for throttling (`429`) and transient storage errors.

If you need custom staleness limits, flush intervals, lease settings, ephemeral local-disk snapshots, or custom retry or size limits, use the [embedded Node.js or Bun API](./embedding.md).

## Persistent volume (single-host or Litestream)

Run one active registry instance per local SQLite database file. To run without object storage, mount a persistent volume at `/data`. The container stores both SQLite (`/data/registry.db`) and module blobs (`/data/blobs`) on that volume:

```sh
# Terminate HTTPS at your proxy, forward to 127.0.0.1:8080, and check /healthz.
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -v protorip-registry-data:/data \
  -e TOKENS="$REGISTRY_TOKENS" \
  ghcr.io/protorip/registry-server:latest
```

If you bind-mount a host directory at `/data`, give the container's `bun` user write access.

To store blobs in S3 or GCS while keeping SQLite on a local persistent volume (for example, with [Litestream](https://litestream.io/) or for a very large metadata database), set `DB_BACKEND=file` and mount `/data`:

```sh
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -v protorip-registry-data:/data \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e S3_BUCKET=my-registry-blobs \
  -e S3_REGION=us-east-1 \
  -e DB_BACKEND=file \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
  ghcr.io/protorip/registry-server:latest
```

### Upgrading from a local volume to Puddle

If an existing local SQLite file is present at `DB_PATH` (`/data/registry.db`) when you configure `S3_BUCKET` or `GCS_BUCKET` without setting `DB_BACKEND`, the server refuses to start rather than silently opening an empty database in object storage. Either set `DB_BACKEND=file` to keep using the local file, or stop the server, upload your `.db` file to `<bucket>/_meta/registry.db` (or your chosen `DB_BUCKET`/`DB_KEY`), and start with `DB_BACKEND=s3` or `DB_BACKEND=gcs`.

## Applying migrations manually

The server applies pending migrations automatically on startup (with zero object-storage writes when a Puddle database is already up to date). To run migrations as an explicit job before starting the server:

```sh
# Against object storage (uses S3_BUCKET / GCS_BUCKET and optional DB_BACKEND, DB_BUCKET, DB_KEY)
docker run --rm --entrypoint bun \
  -e S3_BUCKET=my-registry \
  -e S3_REGION=us-east-1 \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
  ghcr.io/protorip/registry-server:latest /registry/dist/tools/migrate.mjs

# Against a local volume (the image sets DB_PATH=/data/registry.db)
docker run --rm --entrypoint bun -v protorip-registry-data:/data \
  ghcr.io/protorip/registry-server:latest /registry/dist/tools/migrate.mjs
```

## Connecting `buf` over HTTPS

Terminate HTTPS at your reverse proxy or load balancer and forward traffic to port `8080`. Then set `BUF_TOKEN` for your registry's hostname (or run `buf registry login <hostname>`):

```sh
REGISTRY_HOST=registry.example.com
export BUF_TOKEN="${REGISTRY_TOKEN}@${REGISTRY_HOST}"

# Requires Buf 1.46.0 or later.
buf registry whoami "$REGISTRY_HOST"
buf registry module create "$REGISTRY_HOST/team/widgets"
```

Use the same hostname in your `buf.yaml` module names before running `buf push`. Push or [mirror](./mirroring.md) dependencies to the same registry before uploading modules that import them, or enable [cached upstream proxying](./upstream-proxying.md) to resolve allowlisted public dependencies on demand.
