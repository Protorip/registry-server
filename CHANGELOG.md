# @protorip/registry-server

## 0.3.0

### Minor Changes

- 7406f8b: Added opt-in cached upstream proxying for allowlisted BSR modules, enabling dependencies to be fetched, verified, and stored locally for single-registry workflows.
- dff5e85: Added Hono-native embedding and pluggable authorization for embedded registry servers.

  - **Embed directly in Hono apps:** Added `createRegistryMiddleware` to mount the registry on an existing Hono app alongside your own routes and health endpoint. Added `createRegistryApp` when you want a standalone Hono app with `/healthz` included.
  - **Bring your own authorization:** Replaced the `auth` option with a required `authorize` callback that receives the Hono context and the requested registry action. Use it to enforce your own auth or RBAC (throwing `UnauthenticatedError` or `PermissionDeniedError` to deny requests), or pass the built-in `staticTokens()` or `allowAll()` helpers.
  - **Breaking changes for embedded callers:** Moved `hono` (`^4.0.0`) to `peerDependencies`, removed `createRegistryHandler`, and moved `allowPublicModules` to the top level of `RegistryConfig`.

- d7973ff: Upgraded `@puddledb/puddle` to `^0.4.0` and added `DB_CONSISTENCY` presets (`cached-reads`, `strong`, `single-writer`, and `read-only`) along with `HEALTHCHECK_DB` / `checkDatabaseHealth` to control whether `/healthz` runs `SELECT 1` against the database.
- b8b8f1c: Added `@puddledb/puddle` object-storage SQLite persistence and native Google Cloud Storage blob storage, making diskless object-storage persistence the default whenever `S3_BUCKET` or `GCS_BUCKET` is configured.

  - Defaulted `STORAGE_BACKEND` and `DB_BACKEND` to match the configured cloud bucket (`s3` or `gcs`) and removed the `/data` volume declaration from `Dockerfile`. Existing volume-backed deployments with a local SQLite file at `DB_PATH` fail fast at startup until you set `DB_BACKEND=file` or migrate the database to object storage.
  - Added native GCS JSON API blob storage (`GCS_BUCKET`, `GCS_PREFIX`, `GCS_ENDPOINT`, `GCS_ACCESS_TOKEN`, `GCS_SERVICE_ACCOUNT_JSON`, `GCS_CREDENTIALS_FILE`, and ADC/metadata server credentials) along with `DB_BUCKET` and `DB_KEY` overrides.
  - Breaking for embedded callers: changed `RegistryDb`, `migrate()`, and `drizzleNode()` to async Drizzle SQLite, and added `drizzleBun()`, `fromPuddleClient()`, and `puddle()` helpers on `@protorip/registry-server/node` (requires Node.js 24.16+) and `@protorip/registry-server/bun`. Callers must update to `await migrate(db)` and supply an async Drizzle SQLite database; `sqlite()` remains synchronous.

## 0.2.0

### Minor Changes

- 02bb6ae: Add the `protorip-registry-mirror` (`dist/tools/mirror.mjs`) CLI for mirroring Protobuf modules, scopes, and `buf.yaml` dependencies across BSR-compatible registries.

### Patch Changes

- f3b32cf: Mount registry HTTP and Connect endpoints on Hono using `@protorip/connect-hono`.

## 0.1.1

### Patch Changes

- 3ce7bae: Fixed `buf registry whoami` with Buf 1.74 and later by adding support for the stable current-user RPC. Kept the alpha RPC available for older Buf clients and `buf registry login`. Updated the Docker build to use Buf 1.75.0 for Protobuf code generation.
- 62dcee3: Updated the bundled Hono Node.js adapter to 2.1.11, bringing HTTP request handling fixes and performance improvements.

## 0.1.0

Initial release of Protorip Registry Server as an npm package and a Docker image.
