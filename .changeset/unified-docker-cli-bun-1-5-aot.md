---
"@protorip/registry-server": minor
---

Replaced the multi-script Bun runtime Docker image with a single AOT-compiled `registry-server` binary built with Bun 1.5.0 and `--trim` on `debian:bookworm-slim`.

- **Unified Docker CLI:** Invoking the container with no arguments (or `serve`) starts the registry server, while `tokens`, `migrate`, `mirror`, and `healthcheck` run as subcommands on the same binary.
- **Breaking for Docker tool invocations:** Removed the Bun runtime and `/registry/dist/tools/*.mjs` scripts from the container image. Replace `docker run --rm --entrypoint bun <image> /registry/dist/tools/<tool>.mjs ...` with `docker run --rm <image> <tool> ...`. Non-Docker npm and Node/Bun `dist/` entrypoints are unchanged.
