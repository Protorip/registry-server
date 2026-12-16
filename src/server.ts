import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { PuddleError, type PuddleEvent } from "@puddledb/puddle";
import { allowAll, parseTokens, staticTokens } from "./auth.js";
import { ConfigurationError, type LogLevel, type RegistryConfig, type RegistryLogger } from "./config.js";
import { databaseConfigFromEnv, storageConfigFromEnv } from "./db-config.js";
import { createRegistryApp } from "./index.js";

function flag(value: string | undefined) {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new ConfigurationError("Expected true or false");
}

function configFromEnv(env: NodeJS.ProcessEnv) {
  const mode = env.AUTH_MODE ?? "static";
  if (mode !== "static" && mode !== "none")
    throw new ConfigurationError("AUTH_MODE must be static or none");
  const scopes = env.ALLOWED_SCOPES?.split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  const upstreamAllow = env.UPSTREAM_ALLOW?.split(",")
    .map((rule) => rule.trim())
    .filter(Boolean);
  const allowPublicModules = mode === "none" || flag(env.ALLOW_PUBLIC_MODULES);
  const tokens = mode === "static" ? parseTokens(env.TOKENS ?? "") : undefined;
  return {
    mode,
    allowedScopes: scopes?.length ? scopes : undefined,
    allowPublicModules,
    storage: storageConfigFromEnv(env),
    upstream: upstreamAllow?.length
      ? {
          allow: upstreamAllow,
          url: env.UPSTREAM_URL?.trim() || undefined,
          token: env.UPSTREAM_TOKEN || undefined,
          labelTtlMs: env.UPSTREAM_LABEL_TTL_MS?.trim()
            ? Number(env.UPSTREAM_LABEL_TTL_MS)
            : undefined,
        }
      : undefined,
    createAuthorizer: (logger: RegistryLogger): RegistryConfig["authorize"] =>
      mode === "none"
        ? allowAll()
        : staticTokens({
            tokens,
            tokensFile: env.TOKENS_FILE,
            allowPublicReads: allowPublicModules,
            logger,
          }),
  };
}

export function logDbEvent(logger: RegistryLogger, backend: "s3" | "gcs", event: PuddleEvent) {
  if (event.type === "error") {
    logger("error", { event: `db_${backend}_error`, operation: event.operation });
  } else if (event.type === "conflict") {
    logger("warn", { event: `db_${backend}_conflict`, attempt: event.attempt });
  } else if (event.type === "rateLimit") {
    logger("warn", {
      event: `db_${backend}_rate_limit`,
      attempt: event.attempt,
      delayMs: event.delayMs,
      ...(event.retryAfterMs === undefined ? {} : { retryAfterMs: event.retryAfterMs }),
    });
  } else if (event.type === "sizeWarning") {
    logger("warn", {
      event: `db_${backend}_size_warning`,
      byteLength: event.byteLength,
      maxDatabaseBytes: event.maxDatabaseBytes,
      percent: Math.round(event.percent * 10) / 10,
    });
  } else if (event.type === "commit") {
    logger("debug", {
      event: `db_${backend}_commit`,
      byteLength: event.byteLength,
      batchSize: event.batchSize,
      attempts: event.attempts,
      durationMs: event.durationMs,
    });
  } else if (event.type === "refresh") {
    logger("debug", {
      event: `db_${backend}_refresh`,
      byteLength: event.byteLength,
      changed: event.changed ? 1 : 0,
      durationMs: event.durationMs,
    });
  }
}

async function main() {
  if (process.argv.length > 2)
    throw new ConfigurationError("Configure the server with environment variables");
  const port = Number(process.env.PORT?.trim() || 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new ConfigurationError("Invalid PORT");
  const levels: LogLevel[] = ["debug", "info", "warn", "error"];
  const threshold = levels.indexOf((process.env.LOG_LEVEL ?? "info") as LogLevel);
  if (threshold < 0) throw new ConfigurationError("Invalid LOG_LEVEL");
  const config = configFromEnv(process.env);
  const logger: RegistryLogger = (level, event) => {
    if (levels.indexOf(level) < threshold) return;
    const stream = level === "warn" || level === "error" ? process.stderr : process.stdout;
    stream.write(JSON.stringify({ level, ...event }) + "\n");
  };
  const dbConfig = databaseConfigFromEnv(process.env);
  const driver = "Bun" in globalThis ? await import("./bun.js") : await import("./node.js");
  const database =
    dbConfig.type === "file"
      ? driver.sqlite({ path: dbConfig.path })
      : await driver.puddle({
          ...dbConfig.options,
          onEvent: (event) => logDbEvent(logger, dbConfig.type, event),
        });
  let authorize;
  try {
    authorize = config.createAuthorizer(logger);
  } catch (error) {
    await database.close();
    throw error;
  }
  const registry = createRegistryApp({
    database,
    storage: config.storage,
    upstream: config.upstream,
    allowedScopes: config.allowedScopes,
    allowPublicModules: config.allowPublicModules,
    authorize,
    logger,
  });
  const server = serve({ fetch: registry.app.fetch, port }, (address) => {
    logger("info", {
      event: "listening",
      port: address.port,
      auth: config.mode,
      storage: config.storage.type,
      db: dbConfig.type,
    });
  });
  server.once("error", () => {
    logger("error", { event: "listen_failed" });
    process.exitCode = 1;
    void registry.close();
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => server.close(() => void registry.close()));
  }
}

const isMain =
  import.meta.main ??
  (process.argv[1] !== undefined &&
    pathToFileURL(resolve(process.argv[1])).href === import.meta.url);

if (isMain) {
  main().catch((error: unknown) => {
    console.error(
      JSON.stringify({
        level: "error",
        event: "startup_failed",
        message:
          error instanceof ConfigurationError || error instanceof PuddleError
            ? error.message
            : "Check registry configuration and SQLite access",
      }),
    );
    process.exitCode = 1;
  });
}
