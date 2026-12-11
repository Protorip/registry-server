# Embedding in Node.js and Bun

Mount `@protorip/registry-server` in a [Hono](https://hono.dev) app (or any other Fetch-compatible server framework) on Node.js or Bun when you want to integrate your own authentication middleware, serve the registry alongside other routes, or configure [`@puddledb/puddle`](https://www.npmjs.com/package/@puddledb/puddle) beyond the container defaults.

## Install

```sh
npm install @protorip/registry-server hono @hono/node-server
```

- **Node.js:** Import database helpers from `@protorip/registry-server/node` (requires Node.js 24+; `puddle()` requires Node.js 24.16+ for `node:sqlite` serialization).
- **Bun:** Import database helpers from `@protorip/registry-server/bun` (requires Bun 1.4.5+).

> **TypeScript note:** Install `@types/node` and include `node` if your `tsconfig.json` restricts ambient types. Set `skipLibCheck: true` to skip declaration errors in Drizzle ORM 0.45.x, including declarations referencing optional database drivers.

## Embed with Puddle on S3, R2, or GCS

`puddle()` accepts all `@puddledb/puddle` runtime options, defaults `key` to `"_meta/registry.db"`, enables `PRAGMA foreign_keys = ON`, and runs pending migrations automatically on open (skipping uploads when already up to date).

Unlike the Docker image, `puddle()` preserves `@puddledb/puddle`'s own defaults (`maxStalenessMs: 0`, `readMode: "revalidate"`, automatic `writeRetry`/`readRetry`) unless you override them.

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createRegistryHandler } from "@protorip/registry-server";
import { puddle } from "@protorip/registry-server/node"; // Use /bun on Bun.

const database = await puddle({
  s3: { bucket: "my-registry", region: "us-east-1" },
  // Optional overrides:
  key: "_meta/registry.db",
  maxStalenessMs: 15_000,
  readMode: "swr",
  disk: false, // Set to true or { dir: "/tmp/puddle" } for ephemeral temp-file snapshots.
  verifyConditionalWrites: false,
  maxDatabaseBytes: 64 * 1024 * 1024, // Or Infinity to disable the cap.
  onEvent(event) {
    if (event.type === "conflict" || event.type === "rateLimit" || event.type === "error") {
      console.warn(event);
    }
  },
});

const registry = createRegistryHandler({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  auth: { mode: "static", tokensFile: "./registry-tokens.txt" },
});

const app = new Hono();
app.all("/buf.*", (c) => registry.fetch(c.req.raw));
app.get("/healthz", (c) => registry.fetch(c.req.raw));

// On Bun, use Bun.serve({ fetch: app.fetch, port: 8080 }).
const server = serve({ fetch: app.fetch, port: 8080 });
process.once("SIGTERM", () => server.close(() => void registry.close()));
```

For Google Cloud Storage, pass `gcs` to both `puddle()` and `storage`:

```ts
const database = await puddle({
  gcs: { bucket: "my-registry" },
});

const registry = createRegistryHandler({
  database,
  storage: { type: "gcs", bucket: "my-registry" },
  auth: { mode: "static", tokensFile: "./registry-tokens.txt" },
});
```

If `createRegistryHandler()` throws, close `database` directly. The returned `PuddleRegistryDatabase` exposes `database.client` for `stats()`, `refresh()`, and direct Puddle inspection.

### Layering your own authentication

To authorize requests with your host application's middleware, mount your middleware on `/buf.*` before forwarding to `registry.fetch`, and pass `auth: { mode: "none" }`:

```ts
const registry = createRegistryHandler({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  auth: { mode: "none" },
});

const app = new Hono();
app.use("/buf.*", requireOrgAuth);
app.all("/buf.*", (c) => registry.fetch(c.req.raw));
app.get("/healthz", (c) => registry.fetch(c.req.raw));
```

Use `auth: { mode: "none" }` only when your host middleware enforces the permissions required for every operation.

### Bring your own `PuddleClient`

Use `fromPuddleClient(client, { migrate? })` to wrap a Puddle client you opened yourself, such as using `@puddledb/puddle/better-sqlite3` on Node.js 20 or 22, or customizing Puddle client initialization directly:

```ts
import { open } from "@puddledb/puddle/better-sqlite3";
import { createRegistryHandler, fromPuddleClient } from "@protorip/registry-server";

const client = await open({
  s3: { bucket: "my-registry", region: "us-east-1" },
  key: "_meta/registry.db",
  initConnection(conn) {
    conn.exec("PRAGMA foreign_keys = ON;");
  },
});

const database = await fromPuddleClient(client); // Set { migrate: false } to skip migration checks.
const registry = createRegistryHandler({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  auth: { mode: "none" },
});
```

Ensure your client's `initConnection` executes `PRAGMA foreign_keys = ON;`. Closing the returned database closes the wrapped client.

## Embed with local SQLite

Use `sqlite()` for a local SQLite file (migrations run synchronously on open):

```ts
import { createRegistryHandler } from "@protorip/registry-server";
import { sqlite } from "@protorip/registry-server/node"; // Use /bun on Bun.

const database = sqlite({ path: "./data/registry.db" });
const registry = createRegistryHandler({
  database,
  storage: { type: "fs", rootDir: "./data/blobs" },
  auth: { mode: "static", tokensFile: "./registry-tokens.txt" },
});
```

### Application-managed Drizzle connections

To share an existing `node:sqlite` or `bun:sqlite` connection with your host application, wrap it with `drizzleNode` (or `drizzleBun`) and run `await migrate(db)`:

```ts
import { DatabaseSync } from "node:sqlite";
import { migrate } from "@protorip/registry-server";
import { drizzleNode } from "@protorip/registry-server/node";

const client = new DatabaseSync("./app.db");
client.exec("PRAGMA foreign_keys = ON");
const db = drizzleNode(client);
await migrate(db);

// Pass database to createRegistryHandler. The host application owns client.close().
const database = { db, close() {} };
```

## Running the server directly from source

After [building the package](./configuration.md#building-from-source), you can run the server and tools directly with Node.js or Bun:

```sh
# Optional before startup. Uses S3_BUCKET / GCS_BUCKET, --db, or DB_PATH.
node dist/tools/migrate.mjs --db ./data/registry.db

node dist/tools/tokens.mjs --name operator
# Save the second line in registry-tokens.txt, then start the server.
TOKENS_FILE=./registry-tokens.txt node dist/server.js

# Mirror a module directly with Node.js.
BUF_TOKEN="${REGISTRY_TOKEN}@127.0.0.1:8080" \
  node dist/tools/mirror.mjs --from protos.rip/googleapis/googleapis --to http://127.0.0.1:8080
```
