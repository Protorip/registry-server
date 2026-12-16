# Mirroring modules and scopes

Use the mirror tool (`dist/tools/mirror.mjs` or `protorip-registry-mirror`) to copy modules, entire scopes, or `buf.yaml` dependencies (including transitive dependencies on the same source registry) from any BSR-compatible registry into another registry.

Before downloading files, the tool compares each source commit's digest against the target label's current commit and skips unchanged modules. To resolve allowlisted dependencies on demand instead of seeding them with a CLI job, see [Cached upstream proxying](./upstream-proxying.md).

## Seeding public dependencies

Seed shared dependencies from `protos.rip`, `buf.build`, or another BSR-compatible registry into your server. Pass `--visibility public` if your server sets `ALLOW_PUBLIC_MODULES=true` and you want anonymous reads:

```sh
docker run --rm --entrypoint bun \
  -e BUF_TOKEN="${REGISTRY_TOKEN}@registry.example.com" \
  ghcr.io/protorip/registry-server:latest \
  /registry/dist/tools/mirror.mjs \
  --from protos.rip/googleapis/googleapis \
  --to https://registry.example.com
```

## Migrating private modules and scopes

Credentials resolve per host in this order:

1. `--from-token` / `--to-token`
2. `BUF_TOKEN` (`token@host,token2@host2`)
3. `.netrc` (`$NETRC`, `~/.netrc`, or `_netrc` on Windows)
4. Unauthenticated

If you already signed into both registries with `buf registry login`, mount `.netrc` into the container. On Linux, pass `--user "$(id -u):$(id -g)"` with `NETRC=/netrc` if host `0600` file ownership differs from the container's `bun` user:

```sh
# Mirror an entire scope from buf.build to an internal scope, keeping external deps at their original owner/module.
docker run --rm --entrypoint bun \
  -v ~/.netrc:/netrc:ro \
  -e NETRC=/netrc \
  --user "$(id -u):$(id -g)" \
  ghcr.io/protorip/registry-server:latest \
  /registry/dist/tools/mirror.mjs \
  --from buf.build/acme \
  --to https://registry.example.com/internal

# Mirror dependencies listed in buf.yaml and print updated deps: entries.
docker run --rm --entrypoint bun \
  -v "$PWD/buf.yaml:/work/buf.yaml:ro" \
  -e BUF_TOKEN="${BUF_SOURCE_TOKEN}@buf.build,${REGISTRY_TOKEN}@registry.example.com" \
  ghcr.io/protorip/registry-server:latest \
  /registry/dist/tools/mirror.mjs \
  --from-buf-yaml /work/buf.yaml \
  --to https://registry.example.com
```

### Visibility and `buf.yaml` updates

- New modules default to `private` visibility (`--visibility private`), and existing target modules keep their current visibility.
- Pass `--visibility preserve` to copy source module visibility for newly created modules (public modules require `ALLOW_PUBLIC_MODULES=true` on the target server).
- Use `--to <host>/<owner>/<module>` only when mirroring a single source module.
- After mirroring from `buf.yaml`, update your `deps:` entries and run `buf dep update` so `buf.lock` records the target registry's commit IDs.

## Scheduled updates with cron

Because unchanged modules are skipped after a metadata digest check, you can run the mirror tool on a cron schedule (such as a GitHub Actions `schedule` workflow, Kubernetes `CronJob`, or systemd timer) to keep dependencies current:

```yaml
on:
  schedule:
    - cron: "0 4 * * *"

jobs:
  mirror:
    runs-on: ubuntu-latest
    steps:
      - run: |
          docker run --rm --entrypoint bun \
            -e BUF_TOKEN="${{ secrets.REGISTRY_TOKEN }}@registry.example.com" \
            ghcr.io/protorip/registry-server:latest \
            /registry/dist/tools/mirror.mjs \
            --to https://registry.example.com \
            protos.rip/googleapis/googleapis \
            protos.rip/bufbuild/protovalidate
```
