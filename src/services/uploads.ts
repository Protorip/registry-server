import { AmbiguousWriteError } from "@puddledb/puddle";
import { InvalidArgumentError, FailedPreconditionError, AbortedError } from "../errors.js";
import { orderUpload } from "../upload-order.js";
import { and, eq } from "drizzle-orm";
import { commits, commitDependencies } from "../schema.js";
import type { Authorize } from "../auth.js";
import type { RegistryConfig, RegistryLogger } from "../config.js";
import { newId, required, type CommitRow, type ModuleRow, type RegistryDb } from "../db.js";
import { computeB5Digest } from "../digest.js";
import { assignLabel } from "./labels.js";
import {
  createAccess,
  createRefs,
  findModuleLabel,
  moduleTarget,
  recheckLabel,
  recheckModule,
  type ModuleRef,
  type ScopedLabelRef,
} from "./refs.js";
import { filePrefix, type BlobStore } from "../storage.js";
import { validateFiles } from "../upload-validation.js";

interface UploadContent {
  moduleRef?: ModuleRef;
  scopedLabelRefs: (ScopedLabelRef | undefined)[];
  files: { path: string; content: Uint8Array }[];
  sourceControlUrl: string;
}

const B5_DIGEST_TYPE = 1;

function findCommit(db: RegistryDb, moduleId: string, digest: string) {
  return db
    .select()
    .from(commits)
    .where(and(eq(commits.module_id, moduleId), eq(commits.digest_value, digest)))
    .get();
}

export function createUpload(
  db: RegistryDb,
  blobs: BlobStore,
  limits: RegistryConfig["limits"],
  log: RegistryLogger,
) {
  const refs = createRefs(db);
  const { access } = createAccess(refs);
  return async function upload(
    req: { contents: UploadContent[]; depCommitIds: string[] },
    authorize: Authorize,
    registryHost: string,
  ) {
    const external: Array<{ row: CommitRow; mod: ModuleRow }> = [];
    for (const id of new Set(req.depCommitIds)) {
      const dep = await refs.commitById(id);
      await access(authorize, dep.mod);
      external.push(dep);
    }
    const now = Date.now();
    const contents = [];
    for (const content of req.contents) {
      const mod = await refs.module(content.moduleRef);
      const targets: { name: string; id?: string }[] = [];
      const usesDefaultLabel = content.scopedLabelRefs.length === 0;
      for (const ref of content.scopedLabelRefs) {
        if (ref?.case === "name") {
          targets.push({ name: ref.value });
        } else {
          const id = required(ref?.value, "Label ref required", InvalidArgumentError);
          const label = required(await findModuleLabel(db, mod.id, id), "Label not found");
          targets.push({ name: label.name, id });
        }
      }
      if (usesDefaultLabel) targets.push({ name: mod.default_label_name });
      const result = await authorize({
        action: "module.upload",
        ...moduleTarget(mod),
        labels: targets.map(({ name }) => name),
      });
      const actor = result?.actor || "anonymous";
      if (mod.deprecated) throw new FailedPreconditionError("Module is deprecated");
      validateFiles(content.files, limits);
      contents.push({ ...content, mod, actor, targets, usesDefaultLabel });
    }
    if (new Set(contents.map(({ mod }) => mod.id)).size !== contents.length) {
      throw new InvalidArgumentError("Upload contains duplicate modules");
    }
    const published = new Map<
      (typeof contents)[number],
      { row: CommitRow; mod: (typeof contents)[number]["mod"] }
    >();
    const prepared: Array<{
      mod: ModuleRow;
      actor: string;
      row: CommitRow;
      dependencies: Array<{ row: CommitRow; mod: ModuleRow }>;
      existing: CommitRow | undefined;
      files: UploadContent["files"];
      targets: (typeof contents)[number]["targets"];
      usesDefaultLabel: boolean;
    }> = [];
    for (const { content, dependencies: siblings } of orderUpload(
      contents,
      (message) => new InvalidArgumentError(message),
    )) {
      const { mod, actor } = content;
      const dependencies = [
        ...new Map(
          [...external, ...siblings.map((sibling) => published.get(sibling)!)].map((dependency) => [
            dependency.row.id,
            dependency,
          ]),
        ).values(),
      ];
      const digests = dependencies.map(({ row }) => Buffer.from(row.digest_value, "hex"));
      const digest = Buffer.from(computeB5Digest(content.files, digests)).toString("hex");
      const existing = await findCommit(db, mod.id, digest);
      const row: CommitRow = existing ?? {
        id: newId(),
        module_id: mod.id,
        digest_value: digest,
        digest_type: B5_DIGEST_TYPE,
        create_time: now,
        created_by_user_id: actor,
        source_control_url: content.sourceControlUrl || null,
      };
      published.set(content, { row, mod });
      prepared.push({
        mod,
        actor,
        row,
        dependencies,
        existing,
        files: content.files,
        targets: content.targets,
        usesDefaultLabel: content.usesDefaultLabel,
      });
    }
    const written: { prefix: string; actor: string }[] = [];
    try {
      for (const entry of prepared) {
        if (entry.existing) continue;
        const prefix = filePrefix(entry.mod, entry.row.id);
        written.push({ prefix, actor: entry.actor });
        for (const file of entry.files) await blobs.put(prefix + file.path, file.content);
      }
      await db.transaction(
        async (tx) => {
          const txRefs = createRefs(tx);
          for (const { row, mod } of external) {
            await txRefs.commitById(row.id);
            await recheckModule(txRefs, mod);
          }
          for (const { mod, actor, row, existing, targets, usesDefaultLabel, dependencies } of prepared) {
            const currentModule = await recheckModule(txRefs, mod);
            if (currentModule.deprecated) throw new FailedPreconditionError("Module is deprecated");
            const current = await findCommit(tx, mod.id, row.digest_value);
            if (current?.id !== existing?.id)
              throw new AbortedError("Commit changed during upload. Retry the upload.");
            if (usesDefaultLabel && currentModule.default_label_name !== mod.default_label_name) {
              throw new AbortedError("Default label changed during upload. Retry the upload.");
            }
            for (const { name, id } of targets) {
              if (id !== undefined) await recheckLabel(tx, mod.id, id, name);
            }
            if (!existing) {
              await tx.insert(commits).values(row).run();
              for (const dep of dependencies) {
                await tx
                  .insert(commitDependencies)
                  .values({
                    commit_id: row.id,
                    dep_commit_id: dep.row.id,
                    dep_registry: registryHost,
                    dep_owner: dep.mod.slug,
                    dep_module: dep.mod.name,
                    dep_digest: dep.row.digest_value,
                  })
                  .run();
              }
            }
            for (const { name } of targets)
              await assignLabel(tx, mod.id, name, row.id, actor, now);
          }
        },
        { behavior: "immediate" },
      );
    } catch (error) {
      if (!(error instanceof AmbiguousWriteError)) {
        for (const { prefix, actor } of written) {
          await blobs
            .deletePrefix(prefix)
            .catch(() =>
              log("error", { event: "blob_cleanup_failed", prefix, actor }),
            );
        }
      }
      throw error;
    }
    return contents.map((content) => published.get(content)!);
  };
}
