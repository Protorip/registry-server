<p>
  <a href="https://protos.rip">
    <img src="https://protos.rip/logo-oss.svg" alt="Protorip Registry Server" width="56" />
  </a>
</p>

# Protorip Registry Server

A minimal, headless Protobuf module registry for the `buf` CLI. Deploy a single stateless container backed directly by S3, Cloudflare R2, or Google Cloud Storage, without a separate database or attached disk.

Built and maintained by the team behind [protos.rip](https://protos.rip).

## Deploy in one container

Point the container at a storage bucket. Protorip Registry Server stores both module files and registry metadata in the bucket by default.

```sh
docker run -p 8080:8080 \
  -e S3_BUCKET=my-registry \
  -e S3_REGION=us-east-1 \
  ghcr.io/protorip/registry-server:latest
```

Point `buf.yaml` at your registry host and use the `buf` CLI as usual:

```yaml
# buf.yaml
version: v2
modules:
  - path: proto
    name: registry.example.com/acme/payments
```

```sh
buf push
buf dep update
buf breaking --against registry.example.com/acme/payments
```

For token setup and local evaluation without a bucket, see [Getting started](./docs/getting-started.md). For full deployment configs (AWS S3, Cloudflare R2, Google Cloud Storage, and local volumes), see [Deployment](./docs/deployment.md).

## Why Protorip Registry Server

- **One container and one bucket:** Module files and registry metadata both persist to your cloud storage bucket, powered by [Puddle](https://puddledb.dev). Stateless serverless containers like Cloud Run can scale to zero when the registry is idle, with no separate database server or persistent disk to operate. Local volume storage is also supported for offline or single-host setups.
- **Headless by design:** Serves the [`bufbuild/registry-proto`](https://github.com/bufbuild/registry-proto) APIs that the `buf` CLI and CI pipelines call, with role- and scope-based static token authentication built in and no web UI or user database to maintain.
- **Verified `buf` compatibility and easy migration:** Tested against `buf` CLI 1.32 through 1.75 for push, pull, labels, dependency resolution, and breaking-change checks. Includes a mirror CLI to seed public dependencies such as `googleapis/googleapis` or move modules between self-hosted instances, [protos.rip](https://protos.rip), and `buf.build` by updating `buf.yaml`.

## Scope

Protorip Registry Server covers remote module management for the `buf` CLI: publishing, versioning, labels, dependency resolution, breaking-change checks, and mirroring.

For more features like a hosted web UI, generated schema docs, remote code-generation plugins, hosted SDK feeds, or organization and module-level RBAC, check out [protos.rip](https://protos.rip).

## Embed in a Node.js or Bun app

To serve the registry alongside other routes, customize authorization, or tune Puddle options, install `@protorip/registry-server` with [Hono](https://hono.dev) 4 (peer dependency) on Node.js (24.16+ for Puddle) or Bun (1.4.5+):

```sh
npm install @protorip/registry-server hono @hono/node-server
```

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
app.get("/healthz", async (c) =>
  (await registry.checkHealth()) ? c.json({ status: "ok" }) : c.body(null, 503),
);

const server = serve({ fetch: app.fetch, port: 8080 });
process.once("SIGTERM", () => server.close(() => void registry.close()));
```

See [Embedding](./docs/embedding.md) for `createRegistryApp`, custom `authorize` callbacks, Bun setup, Puddle options, and local SQLite.

## Documentation

| Guide                                        | Topics                                                                                                              |
| :------------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| [Getting started](./docs/getting-started.md) | Local Docker evaluation, generating tokens, connecting `buf`, and CLI compatibility                                 |
| [Deployment](./docs/deployment.md)           | Stateless deployment on S3, Cloudflare R2, and GCS, separate database buckets, local volumes, and migrations        |
| [Embedding](./docs/embedding.md)             | Hono middleware and app factories, custom authorization, Puddle options, and local SQLite                           |
| [Mirroring](./docs/mirroring.md)             | Seeding `googleapis` and public dependencies, migrating private scopes, and scheduled cron updates                  |
| [Configuration](./docs/configuration.md)     | Environment variables, token formats, building from source, Drizzle migrations, and tests                           |

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE). Copyright 2026 Strange Computer (Marc Porciuncula).

`Protorip`, `protos.rip`, and the Protorip logo are trademarks of Strange Computer (Marc Porciuncula). Protorip Registry Server is an independent project by Strange Computer and is not affiliated with or endorsed by Buf Technologies, Inc.
