# Configuration and development

Reference for standalone server environment variables, token formats, building from source, schema migrations, and tests.

## Server environment variables

When `STORAGE_BACKEND` is omitted, the server infers `s3` if `S3_BUCKET` is set, `gcs` if `GCS_BUCKET` is set, and `fs` otherwise. When `DB_BACKEND` is omitted, it follows the resolved storage backend (`s3` or `gcs` via Puddle, or `file` for `fs`).

| Variable                                                               | Default or behavior                                                                                                                                                     |
| :--------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                 | `8080`                                                                                                                                                                  |
| `STORAGE_BACKEND`                                                      | Inferred from `S3_BUCKET` or `GCS_BUCKET`, defaulting to `fs`. Explicit values: `fs`, `s3`, or `gcs`.                                                                   |
| `S3_BUCKET`                                                            | Bucket for S3-compatible blob storage (and Puddle SQLite by default). Create the bucket before starting the registry.                                                   |
| `S3_REGION`, `S3_ENDPOINT`, `S3_PREFIX`                                | AWS region (or `auto` for Cloudflare R2), optional custom endpoint, and optional key prefix.                                                                            |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`                             | Optional S3 credential pair. When omitted, the AWS SDK uses its standard credential chain (`AWS_*` env vars, IAM role, shared credentials).                             |
| `S3_FORCE_PATH_STYLE`                                                  | `false`. Set to `true` if your S3-compatible endpoint requires path-style URLs.                                                                                         |
| `GCS_BUCKET`, `GCS_PREFIX`, `GCS_ENDPOINT`                             | Bucket for native GCS JSON API blob storage (and Puddle SQLite by default), optional key prefix, and optional custom GCS endpoint.                                      |
| `GCS_ACCESS_TOKEN`, `GCS_SERVICE_ACCOUNT_JSON`, `GCS_CREDENTIALS_FILE` | Optional GCS credentials. When omitted on `storage.googleapis.com`, uses `GOOGLE_APPLICATION_CREDENTIALS` or the GCP metadata server (Cloud Run, GKE, GCE).             |
| `FS_ROOT`                                                              | `./data/blobs` locally, or `/data/blobs` in Docker (used when `STORAGE_BACKEND=fs`).                                                                                    |
| `DB_BACKEND`                                                           | Follows `STORAGE_BACKEND` (`s3`, `gcs`, or `file` for `fs`). Set `DB_BACKEND=file` to pair S3 or GCS blobs with a local SQLite volume.                                  |
| `DB_BUCKET`                                                            | Optional separate bucket in the same cloud provider for Puddle SQLite. Defaults to `S3_BUCKET` or `GCS_BUCKET`. Does not inherit `S3_PREFIX` or `GCS_PREFIX`.           |
| `DB_KEY`                                                               | `_meta/registry.db`. Object key for the Puddle SQLite file in the database bucket.                                                                                      |
| `DB_PATH`                                                              | `./data/registry.db` locally, or `/data/registry.db` in Docker (used when `DB_BACKEND=file`).                                                                           |
| `AUTH_MODE`                                                            | `static` (requires at least one valid token) or `none` (use only on a trusted network or behind authenticating middleware).                                             |
| `TOKENS`, `TOKENS_FILE`                                                | A JSON array or entries of the form `name:sha256:<hex>[:role]`. Separate inline entries with commas and file entries with newlines. Files reload on change or `SIGHUP`. |
| `ALLOW_PUBLIC_MODULES`                                                 | `false` in `static` auth mode. Set to `true` to allow public module visibility and anonymous pulls of public modules.                                                   |
| `ALLOWED_SCOPES`                                                       | Optional comma-separated list of owner names permitted when creating modules.                                                                                           |
| `LOG_LEVEL`                                                            | `info`. Set to `debug`, `info`, `warn`, or `error`.                                                                                                                     |

For advanced Puddle tuning (such as `maxStalenessMs`, `readMode`, `disk`, `verifyConditionalWrites`, `maxDatabaseBytes`, `writeRetry`, `readRetry`, or `onEvent`), use the [embedded Node.js or Bun API](./embedding.md).

## Token configuration format

A `read` token can pull modules. A `write` token can also push and manage labels. An `admin` token can also create, update, and delete modules. Tokens default to `admin`. To restrict a token to specific owner names, use a JSON entry with a `scopes` array.

Generate hashed entries with `tokens.mjs`:

```sh
docker run --rm --entrypoint bun ghcr.io/protorip/registry-server:latest \
  /registry/dist/tools/tokens.mjs --name operator
```

Inline configuration (`TOKENS`):

```sh
export TOKENS='operator:sha256:<hex>:admin,ci-reader:sha256:<hex>:read'
```

File-based configuration (`TOKENS_FILE`, one entry per line; in Docker, mount the file and set `TOKENS_FILE` to its container path):

```text
operator:sha256:<hex>:admin
ci-reader:sha256:<hex>:read
```

JSON array format with owner scopes:

```json
[
  { "name": "ci-team-a", "hash": "sha256:<hex>", "role": "write", "scopes": ["team-a"] }
]
```

## Building from source

Install dependencies and generate protocol bindings with `buf` on `PATH`:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm codegen
pnpm build
```

### Adding Drizzle migrations

Update `src/schema.ts`, then run Drizzle Kit 0.31 from the package directory:

```sh
drizzle-kit generate --dialect sqlite --schema ./src/schema.ts --out ./drizzle --name describe_change
```

Commit the new numbered SQL file, the updated `drizzle/meta/_journal.json`, and the new snapshot in `drizzle/meta/`. Keep applied migration SQL intact. The initial migration is `drizzle/0000_initial.sql`.

Review generated SQL for SQLite constraints that require manual edits, including `STRICT` and `DEFERRABLE INITIALLY DEFERRED`. Separate multiple statements with `--> statement-breakpoint`.

## Tests

Generate bindings with `pnpm codegen`. Run `pnpm test` for unit, service, and handler tests beside the source (requires Node.js and uses local fixtures).

With `buf`, `bun`, and `openssl` on `PATH`, run `pnpm test-e2e` for the CLI and runtime conformance matrix:

```sh
pnpm codegen
pnpm test
pnpm test-e2e

# Optional on Linux: include the Docker image in the same conformance suite.
docker build -t registry-server-conformance .
REGISTRY_TEST_IMAGE=registry-server-conformance pnpm test-e2e
```

- `e2e/cli.test.ts` verifies Buf Schema Registry protocol compatibility through real `buf` CLI workflows.
- `e2e/runtime-matrix.test.ts` runs registry workflows against embedded Node.js and Bun handlers and the standalone Bun server across auth modes and storage backends.
