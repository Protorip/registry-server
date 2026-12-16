# Cached upstream proxying

Cached upstream proxying serves allowlisted third-party protobuf modules from an upstream BSR-compatible registry on demand, verifies their digests locally, and stores them under your registry hostname.

Proxying is opt-in and enabled by setting `UPSTREAM_ALLOW`. For air-gapped environments, bulk migrations, or scheduled snapshots, use the [mirror CLI](./mirroring.md) instead.

## Enable cached upstream proxying

Set `UPSTREAM_ALLOW` to a comma-separated list of scopes (`googleapis`), exact `scope/module` names (`bufbuild/protovalidate`), or `*` (any scope not owned locally):

```sh
docker run -d --name protorip-registry \
  -p 127.0.0.1:8080:8080 \
  -e TOKENS="$REGISTRY_TOKENS" \
  -e S3_BUCKET=my-registry \
  -e S3_REGION=us-east-1 \
  -e UPSTREAM_ALLOW="googleapis,bufbuild/protovalidate" \
  ghcr.io/protorip/registry-server:latest
```

By default, the server proxies against `https://protos.rip`. To use another BSR-compatible host (such as `https://buf.build` or an internal registry), set `UPSTREAM_URL` and, if the upstream requires authentication, `UPSTREAM_TOKEN`.

## Depend on cached modules from `buf.yaml`

Declare both your own modules and allowlisted upstream dependencies under your registry hostname:

```yaml
# buf.yaml
version: v2
modules:
  - path: proto
    name: registry.example.com/acme/payments
deps:
  - registry.example.com/googleapis/googleapis
  - registry.example.com/bufbuild/protovalidate
```

Run `buf dep update`, `buf build`, and `buf push` against your registry as usual. Cached upstream commits keep their upstream commit IDs, so `buf push` validates dependency commit IDs locally and downstream consumers resolve the entire graph from your registry.

## Caching, precedence, and access control

- **Local scopes take precedence:** Local and upstream modules cannot share a scope. If a local scope exists, requests for that scope stay local; startup rejects overlapping entries between `ALLOWED_SCOPES` and `UPSTREAM_ALLOW`.
- **Upstream targets are read-only:** Local module creates, updates, deletes, uploads, and label writes targeting an allowlisted or cached upstream module return `PermissionDenied`.
- **Transitive dependencies:** When an allowlisted module depends on another module from the same upstream registry, the server caches the full single-registry dependency graph and serves transitive commits by commit ID. Direct name lookups outside `UPSTREAM_ALLOW` return `NotFound`.
- **Authorization and visibility:** Cached modules keep their upstream visibility when `ALLOW_PUBLIC_MODULES=true` and default to `private` otherwise. The server enforces caller authorization against that effective visibility before downloading or storing any blobs.
- **Caching and freshness:** Cached commits are verified by digest before persisting and never expire. Mutable labels (including default labels such as `main`) revalidate after `UPSTREAM_LABEL_TTL_MS` (default `300000` ms, or 5 minutes) and serve the cached label if the upstream is unavailable.
- **Local-only listings and bare IDs:** Listing RPCs and bare ID lookups resolve against local storage only and never call upstream.

See [Configuration](./configuration.md#server-environment-variables) for environment variables and [Embedding](./embedding.md#cached-upstream-proxying) for programmatic configuration.
