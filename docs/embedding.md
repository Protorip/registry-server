# Embedding in Node.js and Bun

Embed `@protorip/registry-server` in a Node.js or Bun service when you want to integrate your own authentication and authorization, serve the registry alongside other [Hono](https://hono.dev) routes, or configure [`@puddledb/puddle`](https://www.npmjs.com/package/@puddledb/puddle) beyond the container defaults.

The package exports two Hono factories:

- `createRegistryMiddleware` returns a Hono middleware for composing the registry into an existing Hono application.
- `createRegistryApp` returns a pre-assembled Hono application with `/healthz` and an empty `404` fallback for dedicated deployments or `Bun.serve` / `@hono/node-server`.

## Install

`hono` (`^4.0.0`) is a peer dependency. Install `@hono/node-server` as well when running on Node.js.

```sh
npm install @protorip/registry-server hono @hono/node-server
```

- **Node.js:** Import database helpers from `@protorip/registry-server/node` (requires Node.js 24+; `puddle()` requires Node.js 24.16+ for `node:sqlite` serialization).
- **Bun:** Import database helpers from `@protorip/registry-server/bun` (requires Bun 1.4.5+).

> **TypeScript note:** Install `@types/node` and include `node` if your `tsconfig.json` restricts ambient types. Set `skipLibCheck: true` to skip declaration errors in Drizzle ORM 0.45.x, including declarations referencing optional database drivers.

## Mount inside a Hono app

Use `createRegistryMiddleware` to mount registry RPCs into an existing Hono app. The middleware matches only registered Connect RPC paths and calls `next()` for every other route. During shutdown, `registry.close()` returns `503` and drains in-flight requests only for registry RPCs without affecting host routes or `/healthz`.

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createRegistryMiddleware, staticTokens } from "@protorip/registry-server";
import { puddle } from "@protorip/registry-server/node"; // Use /bun on Bun.

const database = await puddle({
  s3: { bucket: "my-registry", region: "us-east-1" },
});

const registry = createRegistryMiddleware({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  authorize: staticTokens({ tokensFile: "./registry-tokens.txt" }),
});

const app = new Hono();
app.use(registry.middleware);

// Expose your own health route using registry.checkHealth().
app.get("/healthz", async (c) =>
  (await registry.checkHealth()) ? c.json({ status: "ok" }) : c.body(null, 503),
);

// On Bun, use Bun.serve({ fetch: app.fetch, port: 8080 }).
const server = serve({ fetch: app.fetch, port: 8080 });
process.once("SIGTERM", () => server.close(() => void registry.close()));
```

`registry.checkHealth()` returns `false` once `registry.close()` starts or when `SELECT 1` against the database fails. Set `checkDatabaseHealth: false` on `RegistryConfig` to skip the `SELECT 1` query while still returning `false` during shutdown (useful when Puddle checks the bucket on every read).

## Run as a dedicated Hono app

Use `createRegistryApp` when you want a pre-assembled Hono instance without writing route boilerplate. It mounts `GET` and `HEAD /healthz` (returning `200` with `{"status":"ok"}` when healthy and `503` when shutting down or when SQLite fails), the registry middleware, and an empty `404` fallback.

```ts
import { serve } from "@hono/node-server";
import { createRegistryApp, staticTokens } from "@protorip/registry-server";
import { puddle } from "@protorip/registry-server/node"; // Use /bun on Bun.

const database = await puddle({
  s3: { bucket: "my-registry", region: "us-east-1" },
});

const registry = createRegistryApp({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  authorize: staticTokens({ tokensFile: "./registry-tokens.txt" }),
});

// On Bun, use Bun.serve({ fetch: registry.app.fetch, port: 8080 }).
const server = serve({ fetch: registry.app.fetch, port: 8080 });
process.once("SIGTERM", () => server.close(() => void registry.close()));
```

## Authorization

Every registry configuration requires an `authorize` option. Start with one of the built-in authorizers, or supply a custom callback when you need to integrate your host app's authentication or enforce per-action rules.

### Built-in authorizers

- **`staticTokens(options)`:** Uses the same hashed or plaintext `psr_` token model as the container server. Accepts `{ tokens?, tokensFile?, allowPublicReads?, logger? }`, caches verified Bearer tokens per request, and reloads `tokensFile` on file change or `SIGHUP`.
- **`allowAll(actor = "anonymous")`:** Allows every operation as the given actor. Use `allowAll()` only on a trusted network or when upstream controls enforce every permission.

### Custom `authorize(c, req)` callbacks

When you want to authenticate requests with your own Hono middleware or enforce fine-grained rules (such as protected labels or admin-only deletes), pass a callback `(c, req) => AuthResult | Promise<AuthResult>` or an `Authorizer` object `{ authorize, close? }`.

Authenticate the caller in upstream Hono middleware, store it on Hono context, and read it in `authorize(c, req)`:

```ts
import { Hono } from "hono";
import {
  createRegistryMiddleware,
  PermissionDeniedError,
  UnauthenticatedError,
} from "@protorip/registry-server";

type User = { email: string; isAdmin: boolean; isCi: boolean; scopes: string[] };
type AppEnv = { Variables: { user?: User } };

const registry = createRegistryMiddleware<AppEnv>({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  allowPublicModules: true,
  authorize(c, req) {
    const user = c.get("user");
    if (
      req.action === "module.list" ||
      (req.action === "module.read" && req.visibility === "public") ||
      (req.action === "owner.read" && req.visibility !== "private")
    ) {
      return { actor: user?.email };
    }
    if (!user) throw new UnauthenticatedError("Authentication required");
    if ("scope" in req && req.scope && !user.scopes.includes(req.scope)) {
      throw new PermissionDeniedError("Scope access denied");
    }
    switch (req.action) {
      case "module.create":
      case "module.update":
      case "module.delete":
        if (!user.isAdmin) throw new PermissionDeniedError("Admin permission required");
        break;
      case "module.upload":
        if (req.labels.includes("main") && !user.isCi) {
          throw new PermissionDeniedError("Only CI can push to main");
        }
        break;
      case "label.update":
      case "label.archive":
        if (req.label === "main" && !user.isCi) {
          throw new PermissionDeniedError("Protected label");
        }
        break;
    }
    return { actor: user.email };
  },
});

const app = new Hono<AppEnv>();
app.use(yourAuthMiddleware); // Populates c.set("user", ...).
app.use(registry.middleware);
```

Every `AuthRequest` variant includes `rpc: { service: string; method: string }` for the active Connect RPC, plus resolved resource fields for that action:

| `action` | Resolved fields on `req` |
| :--- | :--- |
| `"identity.read"` | None (`GetCurrentUser` / `buf registry whoami`). |
| `"owner.read"` | `scope?: string`, `visibility?: "public" \| "private"` |
| `"module.list"` | None (initial gate before per-module `"module.read"` checks). |
| `"module.read"` | `scope`, `module`, `visibility` |
| `"module.create"` | `scope`, `module`, `visibility`, `defaultLabelName` |
| `"module.update"` | `scope`, `module`, `visibility`, `changes` (`visibility?`, `deprecated?`, `defaultLabelName?`, `description?`, `url?`) |
| `"module.delete"` | `scope`, `module`, `visibility` |
| `"module.upload"` | `scope`, `module`, `visibility`, `labels: string[]` (resolved target label names, defaulting to the module's default label) |
| `"label.update"` | `scope`, `module`, `visibility`, `label`, `commitId` |
| `"label.archive"` | `scope`, `module`, `visibility`, `label` |
| `"label.unarchive"` | `scope`, `module`, `visibility`, `label` |

- **Actor identity:** Return `{ actor: "..." }` to identify the caller for `buf registry whoami`, commit `created_by_user_id`, label audit events, and RPC logs. `identity.read` (`buf registry whoami`) requires a non-empty `actor` string and returns `Unauthenticated` when omitted.
- **Errors:** Throw `UnauthenticatedError` to return a Connect `unauthenticated` error, or `PermissionDeniedError` to return `permission_denied`. During `ListModules`, the registry checks `module.list` and then excludes modules whose per-module `module.read` check throws either error.
- **Public modules:** Set `allowPublicModules: true` on the registry config to allow creating or updating modules with public visibility (defaults to `false`). Allow anonymous access to `module.list`, public `module.read`, and non-private `owner.read` inside `authorize` if you want anonymous pulls of public modules.
- **Batch and list RPCs:** `ListModules`, `Upload`, and `GetGraph` invoke `authorize` once per resolved module. Authenticate once in upstream Hono middleware (storing the caller on `c`) so `authorize` stays fast.

### Resource cleanup

Calling `registry.close()` drains in-flight registry RPCs, calls `authorize.close()` when present (stopping `tokensFile` watchers), closes the blob store, and closes `database`. If `createRegistryMiddleware()` or `createRegistryApp()` throws during initialization, those resources are closed automatically.

## Cached upstream proxying

Pass `upstream` on `RegistryConfig` to resolve allowlisted dependencies from an upstream BSR-compatible registry on demand and cache verified commits locally. Omit `upstream` to keep proxying disabled.

```ts
const registry = createRegistryApp({
  database,
  storage: { type: "s3", bucket: "my-registry", region: "us-east-1" },
  authorize: staticTokens({ tokensFile: "./registry-tokens.txt" }),
  upstream: {
    allow: ["googleapis", "bufbuild/protovalidate"],
  },
});
```

`UpstreamConfig` accepts the same `allow`, `url`, `token`, and `labelTtlMs` options as the standalone `UPSTREAM_*` [environment variables](./configuration.md#server-environment-variables), plus embedded-only `fetch`, `timeoutMs` (default `10_000`), `maxGraphCommits` (default `256`), and `maxGraphDepth` (default `64`). When `allowPublicModules` is `true`, cold misses inspect upstream module metadata so `authorize(c, req)` runs with the module's actual `visibility` before downloading or caching commits; when `allowPublicModules` is `false`, `authorize(c, req)` runs with `visibility: "private"` before contacting upstream. See [Cached upstream proxying](./upstream-proxying.md) for allowlist rules, read-only boundaries, and caching behavior.

## Storage and database backends

### Puddle on S3, R2, or GCS

`puddle()` forwards all runtime options to `@puddledb/puddle`, defaults `key` to `"_meta/registry.db"`, enables `PRAGMA foreign_keys = ON`, and runs pending migrations on open (skipping uploads when already up to date). The returned `PuddleRegistryDatabase` exposes the underlying `database.client`. To configure common consistency profiles, pass Puddle's `cachedReads()`, `singleWriter()`, or `readOnly()` preset helpers from `@puddledb/puddle` directly into `puddle()`. See the [Puddle documentation](https://puddledb.dev) for available backend, caching, lease, retry, and event options.

For Google Cloud Storage, pass `gcs` to both `puddle()` and `storage`:

```ts
const database = await puddle({ gcs: { bucket: "my-registry" } });

const registry = createRegistryApp({
  database,
  storage: { type: "gcs", bucket: "my-registry" },
  authorize: staticTokens({ tokensFile: "./registry-tokens.txt" }),
});
```

### Bring your own `PuddleClient`

Use `fromPuddleClient(client, { migrate? })` to wrap a `PuddleClient` you opened yourself (for example, with `@puddledb/puddle/better-sqlite3` on Node.js 20 or 22):

```ts
import { open } from "@puddledb/puddle/better-sqlite3";
import { fromPuddleClient } from "@protorip/registry-server";

const client = await open({
  s3: { bucket: "my-registry", region: "us-east-1" },
  key: "_meta/registry.db",
  initConnection(conn) {
    conn.exec("PRAGMA foreign_keys = ON;");
  },
});

// Pass database to createRegistryMiddleware or createRegistryApp.
const database = await fromPuddleClient(client); // Set { migrate: false } to skip migration checks.
```

Ensure your client's `initConnection` executes `PRAGMA foreign_keys = ON;`. Closing the returned database closes the wrapped client.

### Local SQLite

Use `sqlite()` for a local SQLite file (migrations run synchronously on open):

```ts
import { createRegistryApp, staticTokens } from "@protorip/registry-server";
import { sqlite } from "@protorip/registry-server/node"; // Use /bun on Bun.

const database = sqlite({ path: "./data/registry.db" });
const registry = createRegistryApp({
  database,
  storage: { type: "fs", rootDir: "./data/blobs" },
  authorize: staticTokens({ tokensFile: "./registry-tokens.txt" }),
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

// Pass database to createRegistryMiddleware or createRegistryApp. The host owns client.close().
const database = { db, close() {} };
```

`migrate()` tracks state in a dedicated `__protorip_registry_migrations` table, while the registry creates unprefixed tables (`scopes`, `modules`, `commits`, `labels`, `label_events`, `commit_dependencies`). Unless your host app needs cross-table joins or shared transactions with registry data, prefer a dedicated SQLite file or Puddle key; if you share one database, exclude those tables from host schema-diff tools such as Drizzle Kit (`tablesFilter`).

## Running the server directly from source

After [building the package](../CONTRIBUTING.md#development-setup), you can run the server and tools directly with Node.js or Bun:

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
