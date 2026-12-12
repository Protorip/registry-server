---
"@protorip/registry-server": minor
---

Added `@puddledb/puddle` object-storage SQLite persistence and native Google Cloud Storage blob storage, making diskless object-storage persistence the default whenever `S3_BUCKET` or `GCS_BUCKET` is configured.

- Defaulted `STORAGE_BACKEND` and `DB_BACKEND` to match the configured cloud bucket (`s3` or `gcs`) and removed the `/data` volume declaration from `Dockerfile`. Existing volume-backed deployments with a local SQLite file at `DB_PATH` fail fast at startup until you set `DB_BACKEND=file` or migrate the database to object storage.
- Added native GCS JSON API blob storage (`GCS_BUCKET`, `GCS_PREFIX`, `GCS_ENDPOINT`, `GCS_ACCESS_TOKEN`, `GCS_SERVICE_ACCOUNT_JSON`, `GCS_CREDENTIALS_FILE`, and ADC/metadata server credentials) along with `DB_BUCKET` and `DB_KEY` overrides.
- Breaking for embedded callers: changed `RegistryDb`, `migrate()`, and `drizzleNode()` to async Drizzle SQLite, and added `drizzleBun()`, `fromPuddleClient()`, and `puddle()` helpers on `@protorip/registry-server/node` (requires Node.js 24.16+) and `@protorip/registry-server/bun`. Callers must update to `await migrate(db)` and supply an async Drizzle SQLite database; `sqlite()` remains synchronous.
