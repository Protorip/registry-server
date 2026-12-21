FROM bufbuild/buf:1.75.0 AS buf
FROM oven/bun:1.5.0-slim AS bun-runtime
FROM node:24-bookworm-slim AS build
WORKDIR /registry
COPY --from=buf /usr/local/bin/buf /usr/local/bin/buf
COPY --from=buf /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts
COPY buf.gen.yaml tsconfig.json ./
COPY proto proto
COPY src src
RUN pnpm codegen
RUN bun check --aot --explain=trim src/docker-cli.mts
RUN bun compile --trim src/docker-cli.mts --outfile /registry/registry-server

FROM debian:bookworm-slim
WORKDIR /registry
COPY --from=buf /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /registry/registry-server ./registry-server
COPY drizzle drizzle
COPY LICENSE NOTICE ./
RUN groupadd --gid 1000 registry && useradd --uid 1000 --gid registry --create-home registry \
    && mkdir /data && chown registry:registry /data
USER registry
ENV PORT=8080 DB_PATH=/data/registry.db FS_ROOT=/data/blobs
EXPOSE 8080
HEALTHCHECK CMD ["/registry/registry-server", "healthcheck"]
ENTRYPOINT ["/registry/registry-server"]
