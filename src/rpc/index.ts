import type { ConnectRouter } from "@connectrpc/connect";
import type { RegistryConfig, RegistryLogger } from "../config.js";
import type { RegistryDb } from "../db.js";
import { createCommits } from "../services/commits.js";
import { createDownloads } from "../services/downloads.js";
import { createLabels } from "../services/labels.js";
import { createModules } from "../services/modules.js";
import { createOwners } from "../services/owners.js";
import { createUpload } from "../services/uploads.js";
import type { BlobStore } from "../storage.js";
import { registerCommits } from "./commits.js";
import { registerIdentity } from "./identity.js";
import type { GetAuthorize } from "./inputs.js";
import { registerLabels } from "./labels.js";
import { registerModules } from "./modules.js";
import { registerTransfers } from "./transfers.js";

export function registerServices(
  router: ConnectRouter,
  db: RegistryDb,
  blobs: BlobStore,
  config: Pick<RegistryConfig, "allowedScopes" | "allowPublicModules" | "limits">,
  getAuthorize: GetAuthorize,
  log: RegistryLogger,
) {
  registerIdentity(router, createOwners(db), getAuthorize);
  registerModules(
    router,
    createModules(db, blobs, config.allowedScopes, config.allowPublicModules ?? false, log),
    getAuthorize,
  );
  registerLabels(router, createLabels(db), getAuthorize);
  registerCommits(router, createCommits(db), getAuthorize);
  registerTransfers(
    router,
    createUpload(db, blobs, config.limits, log),
    createDownloads(db, blobs),
    getAuthorize,
  );
}
