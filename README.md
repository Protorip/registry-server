<p>
  <a href="https://protos.rip">
    <img src="https://protos.rip/logo-oss.svg" alt="Protorip Registry Server" width="56" />
  </a>
</p>

# Protorip Registry Server

A self-hosted, headless Protobuf module registry for the `buf` CLI. It runs with minimal infrastructure backed by S3, Cloudflare R2, or Google Cloud Storage with no provisioned disks, always-on servers, or separate database to manage.

Built and maintained by the team behind [protos.rip](https://protos.rip).

## Drop-in `buf` compatibility

The registry server implements the same open-source [`bufbuild/registry-proto`](https://github.com/bufbuild/registry-proto) protocol as [buf.build](https://buf.build), so it works directly with `buf` CLI for everyday workflows. You can push and pull modules, manage labels, run breaking-change checks, and generate code against remote schemas. Tested against `buf` CLI 1.32 through 1.75.

Point `buf.yaml` at your registry hostname and run `buf` commands as usual:

```yaml
# buf.yaml
version: v2
modules:
  - path: proto
    name: registry.example.com/acme/payments
deps:
  - registry.example.com/googleapis/googleapis
```

```sh
buf dep update
buf push
buf breaking --against registry.example.com/acme/payments
```

To access core public dependencies like `googleapis/googleapis`, you can enable automatic [cached upstream proxying](./docs/upstream-proxying.md) or mirror modules manually with the [included tool](./docs/mirroring.md).

## Zero-database deployment

Protorip Registry Server runs without the need for a dedicated database or persistent disk, so you can deploy it on scale-to-zero platforms like Cloud Run or single-host and air-gapped servers. Using [Puddle](https://puddledb.dev), it persists both module files and an SQLite database directly to S3, Cloudflare R2, Google Cloud Storage, or a mounted local volume.

```sh
docker run -p 8080:8080 \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e S3_BUCKET=my-registry \
  -e S3_REGION=us-east-1 \
  -e UPSTREAM_ALLOW="googleapis,bufbuild/protovalidate" \
  ghcr.io/protorip/registry-server:latest
```

Follow the [Getting started](./docs/getting-started.md) guide to run through local evaluation without a bucket or remote deployment. See [Deployment](./docs/deployment.md) for all configuration options and full deployment instructions.

## Bundled auth

The registry server Docker image comes with optional authentication backed by statically configured role-bound tokens.

## Embedding

The `@protorip/registry-server` npm package exports the registry as a [Hono](https://hono.dev) middleware so you can customise the server or integrate your own authentication and authorization on Node or Bun.

```sh
npm install @protorip/registry-server hono @hono/node-server
```

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createRegistryMiddleware, staticTokens } from "@protorip/registry-server";
import { puddle } from "@protorip/registry-server/node"; // Use /bun on Bun.

// Configure Puddle bucket-backed database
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
app.get("/healthz", async (c) => {
  if (await registry.checkHealth()) {
    return c.json({ status: "ok" });
  }
  return c.body(null, 503);
});

const server = serve({ fetch: app.fetch, port: 8080 });
process.once("SIGTERM", () => server.close(() => void registry.close()));
```

See [Embedding](./docs/embedding.md) for full options and authorization examples.

## What's included

Protorip Registry Server includes everything you need for self-hosted `buf` module management: publishing, sharing, versioning, labels, breaking-change checks, cached upstream proxying, and mirroring. Pair it with your local or CI `buf generate` workflows for code generation.

For a hosted web UI, generated schema docs, remote code-generation plugins, hosted SDK feeds, and organization-level RBAC, consider checking out [protos.rip](https://protos.rip).

## Documentation

| Guide                                                   | Topics                                                                                                         |
| :------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------- |
| [Getting started](./docs/getting-started.md)            | Local Docker evaluation, generating tokens, and connecting `buf`                                               |
| [Deployment](./docs/deployment.md)                      | Stateless deployment on S3, Cloudflare R2, and GCS, separate database buckets, local volumes, and migrations   |
| [Embedding](./docs/embedding.md)                        | Hono middleware and app factories, custom authorization, Puddle options, and local SQLite                      |
| [Cached upstream proxying](./docs/upstream-proxying.md) | Optional on-demand upstream proxying, scope and module allowlists, local caching, and label freshness          |
| [Mirroring](./docs/mirroring.md)                        | Explicit seeding of `googleapis` and public dependencies, migrating private scopes, and scheduled cron updates |
| [Configuration](./docs/configuration.md)                | Environment variables and token formats                                                                        |

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE). Copyright 2026 Strange Computer (Marc Porciuncula).

`Protorip`, `protos.rip`, and the Protorip logo are trademarks of Strange Computer (Marc Porciuncula). Protorip Registry Server is an independent project by Strange Computer and is not affiliated with or endorsed by Buf Technologies, Inc.
