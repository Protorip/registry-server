import { ConfigurationError } from "./config.js";
import { createRegistry } from "@bufbuild/protobuf";
import { file_buf_registry_priv_validate_v1beta1_validate } from "./gen/buf/registry/priv/validate/v1beta1/validate_pb.js";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import {
  Code,
  ConnectError,
  createConnectRouter,
  createContextKey,
  type HandlerContext,
  type Interceptor,
} from "@connectrpc/connect";
import { connectMiddleware, honoContextKey } from "@protorip/connect-hono";
import { Hono, type Context, type Env, type MiddlewareHandler } from "hono";
import { createValidator } from "@bufbuild/protovalidate";
import type { Authorize } from "./auth.js";
import type { RegistryConfig, RegistryLogger } from "./config.js";

import { mapError } from "./rpc/errors.js";
import { registerServices } from "./rpc/index.js";
import { createBlobStore } from "./storage.js";

export {
  allowAll,
  staticTokens,
  type AuthAction,
  type AuthRequest,
  type AuthRpc,
  type AuthResult,
  type Authorizer,
  type AuthorizerFn,
  type ModuleVisibilityName,
} from "./auth.js";
export { PermissionDeniedError, UnauthenticatedError } from "./errors.js";
export { ConfigurationError } from "./config.js";
export {
  fromPuddleClient,
  migrate,
  type PuddleRegistryDatabase,
  type RegistryPuddleOptions,
} from "./driver.js";
export type { RegistryDb } from "./db.js";
export type {
  LogLevel,
  RegistryConfig,
  RegistryDatabase,
  RegistryLogger,
  StaticTokenEntry,
  StorageConfig,
  TokenRole,
  UpstreamConfig,
} from "./config.js";

const authorizeKey = createContextKey<Authorize | undefined>(undefined);
function getAuthorize(ctx: HandlerContext): Authorize {
  return ctx.values.get(authorizeKey)!;
}

const mutations = new Set([
  "Upload",
  "CreateModules",
  "UpdateModules",
  "DeleteModules",
  "CreateOrUpdateLabels",
  "ArchiveLabels",
  "UnarchiveLabels",
]);
const compress = promisify(gzip);
const decompress = promisify(gunzip);

export function createRegistryMiddleware<E extends Env = Env>(config: RegistryConfig<Context<E>>): {
  middleware: MiddlewareHandler<E>;
  checkHealth(): Promise<boolean>;
  close(): Promise<void>;
} {
  const logger: RegistryLogger =
    config.logger ??
    ((level, event) => {
      if (level === "warn" || level === "error") console.error(JSON.stringify({ level, ...event }));
    });
  const log: RegistryLogger = (level, event) => {
    try {
      logger(level, event);
    } catch {
      // A host logging failure cannot change an RPC outcome.
    }
  };
  const authorizer = typeof config.authorize === "function"
    ? { authorize: config.authorize }
    : config.authorize;
  let blobs: ReturnType<typeof createBlobStore> | undefined;
  async function dispose() {
    try {
      await authorizer.close?.();
    } finally {
      try {
        blobs?.close();
      } finally {
        await config.database.close();
      }
    }
  }

  try {
    for (const limit of Object.values(config.limits ?? {})) {
      if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new ConfigurationError("Limits must be positive integers");
    }
    blobs = createBlobStore(config.storage);
    const validator = createValidator({
      registry: createRegistry(file_buf_registry_priv_validate_v1beta1_validate),
    });
    const intercept: Interceptor = (next) => async (request) => {
      let actor: string | undefined;
      const method = request.method.name;
      try {
        request.signal.throwIfAborted();
        const context = request.contextValues.get(honoContextKey) as Context<E>;
        request.contextValues.set(authorizeKey, async (input) => {
          const result = await authorizer.authorize(context, {
            ...input,
            rpc: { service: request.service.typeName, method },
          });
          actor ??= result?.actor;
          return result;
        });
        if (!request.stream) {
          const result = validator.validate(request.method.input, request.message);
          if (result.kind === "error")
            throw new ConnectError("Invalid validation configuration", Code.Internal);
          if (result.kind === "invalid")
            throw new ConnectError("Request validation failed", Code.InvalidArgument);
        }
        const response = await next(request);
        log(mutations.has(method) ? "info" : "debug", {
          event: "rpc",
          method,
          actor: actor ?? "anonymous",
        });
        return response;
      } catch (error) {
        const failure = mapError(error);
        if (failure.code === Code.PermissionDenied || failure.code === Code.Unauthenticated) {
          log("warn", {
            event: "rpc_denied",
            method,
            actor: actor ?? "anonymous",
            code: failure.code,
          });
        }
        if (failure.code === Code.Internal || failure.code === Code.Unknown) {
          log("error", { event: "rpc_error", method, actor: actor ?? "anonymous" });
          throw new ConnectError("Internal registry error", Code.Internal);
        }
        throw failure;
      }
    };
    const router = createConnectRouter({
      grpc: false,
      grpcWeb: false,
      readMaxBytes: 64 * 1024 * 1024,
      acceptCompression: [
        {
          name: "gzip",
          compress: (bytes) => compress(bytes),
          decompress: (bytes, limit) => decompress(bytes, { maxOutputLength: limit }),
        },
      ],
      interceptors: [intercept],
    });
    registerServices(router, config.database.db, blobs, config, getAuthorize, log);
    const dispatch = connectMiddleware<E>(router);
    const rpcPaths = new Set(router.handlers.map(({ requestPath }) => requestPath));
    const pending = new Set<Promise<void>>();
    let closing: Promise<void> | undefined;
    return {
      async middleware(c, next) {
        if (!rpcPaths.has(c.req.path)) return next();
        if (closing) return c.body(null, 503);
        const done = Promise.withResolvers<void>();
        pending.add(done.promise);
        try {
          return await dispatch(c, next);
        } finally {
          pending.delete(done.promise);
          done.resolve();
        }
      },
      async checkHealth() {
        if (closing) return false;
        if (config.checkDatabaseHealth === false) return true;
        try {
          await config.database.db.run("SELECT 1");
          return !closing;
        } catch {
          return false;
        }
      },
      close() {
        return (closing ??= Promise.allSettled(pending).then(dispose));
      },
    };
  } catch (error) {
    void dispose().catch(() => log("error", { event: "registry_cleanup_failed" }));
    throw error;
  }
}

export function createRegistryApp(config: RegistryConfig<Context>): {
  app: Hono;
  close(): Promise<void>;
} {
  const registry = createRegistryMiddleware(config);
  const app = new Hono();
  app.get("/healthz", async (c) => {
    if (!(await registry.checkHealth())) return c.body(null, 503);
    return c.json({ status: "ok" });
  });
  app.use(registry.middleware);
  app.notFound((c) => c.body(null, 404));
  return { app, close: registry.close };
}
