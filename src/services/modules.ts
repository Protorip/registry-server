import {
  AlreadyExistsError,
  FailedPreconditionError,
  InvalidArgumentError,
  PermissionDeniedError,
  UnauthenticatedError,
} from "../errors.js";
import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { ModuleVisibility } from "../gen/buf/registry/module/v1/module_pb.js";
import type { Authorize } from "../auth.js";
import type { RegistryConfig, RegistryLogger } from "../config.js";
import {
  newId,
  page,
  required,
  timeOrder,
  type ModuleRow,
  type PageOptions,
  type RegistryDb,
  type TimeOrder,
} from "../db.js";
import { scopes, modules, commits, commitDependencies, labels } from "../schema.js";
import { commitPrefix, type BlobStore } from "../storage.js";
import {
  createAccess,
  createRefs,
  moduleQuery,
  moduleTarget,
  moduleVisibility,
  recheckModule,
  PUBLIC_MODULE_VISIBILITY,
  type ModuleRef,
  type OwnerRef,
} from "./refs.js";

interface CreateModule {
  ownerRef?: OwnerRef;
  name: string;
  visibility: number;
  defaultLabelName: string;
  description: string;
  url: string;
}

interface UpdateModule {
  moduleRef?: ModuleRef;
  visibility?: number;
  deprecated?: boolean;
  defaultLabelName?: string;
  description?: string;
  url?: string;
}

export function createModules(
  db: RegistryDb,
  blobs: BlobStore,
  allowedScopes: RegistryConfig["allowedScopes"],
  allowPublic: boolean,
  log: RegistryLogger,
) {
  const refs = createRefs(db);
  const { access } = createAccess(refs);
  function visibility(value: number) {
    if (value === PUBLIC_MODULE_VISIBILITY && !allowPublic)
      throw new PermissionDeniedError("Public modules are disabled");
    return value;
  }
  return {
    async getModules(moduleRefs: (ModuleRef | undefined)[], authorize: Authorize) {
      const result = [];
      for (const ref of moduleRefs) result.push(await access(authorize, await refs.module(ref)));
      return result;
    },
    async listModules(
      req: PageOptions & { ownerRefs: (OwnerRef | undefined)[]; order: TimeOrder },
      authorize: Authorize,
      assertOwnerAllowed?: (ref: OwnerRef | undefined, authorize: Authorize) => Promise<void>,
    ) {
      await authorize({ action: "module.list" });
      const owners = new Set<string>();
      for (const ref of req.ownerRefs) {
        await assertOwnerAllowed?.(ref, authorize);
        owners.add(required(await refs.owner(ref), "Owner not found").id);
      }
      const candidates = await moduleQuery(db).orderBy(...timeOrder(req.order, modules)).all();
      const rows = [];
      for (const mod of candidates) {
        if (owners.size && !owners.has(mod.scope_id)) continue;
        try {
          await access(authorize, mod);
          rows.push(mod);
        } catch (error) {
          if (!(error instanceof PermissionDeniedError || error instanceof UnauthenticatedError)) {
            throw error;
          }
        }
      }
      return page(rows, req);
    },
    async createModules(
      values: CreateModule[],
      authorize: Authorize,
      assertWritable?: (scope: string, module: string) => Promise<void>,
    ) {
      const targets: { value: CreateModule; slug: string; visibilityValue: number }[] = [];
      for (const value of values) {
        const scope = await refs.owner(value.ownerRef);
        const slug = required(
          scope?.slug ?? (value.ownerRef?.case === "name" ? value.ownerRef.value : undefined),
          "Owner not found",
        );
        const requestedVisibility = value.visibility === ModuleVisibility.UNSPECIFIED
          ? ModuleVisibility.PRIVATE
          : value.visibility;
        await authorize({
          action: "module.create",
          scope: slug,
          module: value.name,
          visibility: moduleVisibility(requestedVisibility),
          defaultLabelName: value.defaultLabelName || "main",
        });
        await assertWritable?.(slug, value.name);
        if (allowedScopes && !allowedScopes.includes(slug)) {
          throw new PermissionDeniedError("Scope is not allowed");
        }
        targets.push({ value, slug, visibilityValue: visibility(requestedVisibility) });
      }
      return db.transaction(
        async (tx) => {
          const refs = createRefs(tx);
          const created = [];
          for (const { value, slug, visibilityValue } of targets) {
            const scope = await refs.owner(value.ownerRef);
            if (value.ownerRef?.case === "id") required(scope, "Owner not found");
            const now = Date.now();
            const scopeId = scope?.id ?? newId();
            if (!scope)
              await tx
                .insert(scopes)
                .values({
                  id: scopeId,
                  name: slug,
                  slug,
                  create_time: now,
                  update_time: now,
                })
                .run();
            if (
              await tx
                .select({ id: modules.id })
                .from(modules)
                .where(and(eq(modules.scope_id, scopeId), eq(modules.name, value.name)))
                .get()
            ) {
              throw new AlreadyExistsError("Module already exists");
            }
            const saved = (await tx
              .insert(modules)
              .values({
                id: newId(),
                scope_id: scopeId,
                name: value.name,
                visibility: visibilityValue,
                default_label_name: value.defaultLabelName || "main",
                description: value.description,
                url: value.url,
                create_time: now,
                update_time: now,
              })
              .returning()
              .get())!;
            created.push({ ...saved, slug });
          }
          return created;
        },
        { behavior: "immediate" },
      );
    },
    async updateModules(values: UpdateModule[], authorize: Authorize) {
      const targets: { value: UpdateModule; id: string }[] = [];
      const originals = new Map<string, ModuleRow>();
      const projectedVisibility = new Map<string, number>();
      for (const value of values) {
        const mod = await refs.module(value.moduleRef);
        const original = originals.get(mod.id) ?? mod;
        const { visibility: nextVisibility, deprecated, defaultLabelName, description, url } = value;
        await authorize({
          action: "module.update",
          ...moduleTarget(original, projectedVisibility.get(mod.id)),
          changes: {
            ...(nextVisibility !== undefined && { visibility: moduleVisibility(nextVisibility) }),
            ...(deprecated !== undefined && { deprecated }),
            ...(defaultLabelName !== undefined && { defaultLabelName }),
            ...(description !== undefined && { description }),
            ...(url !== undefined && { url }),
          },
        });
        if (nextVisibility !== undefined) {
          projectedVisibility.set(mod.id, visibility(nextVisibility));
        }
        originals.set(mod.id, original);
        targets.push({ value, id: mod.id });
      }
      return db.transaction(
        async (tx) => {
          const refs = createRefs(tx);
          const updated = [];
          for (const mod of originals.values()) await recheckModule(refs, mod);
          for (const { value, id } of targets) {
            const mod = await refs.module({ case: "id", value: id });
            if (value.defaultLabelName !== undefined) {
              if (value.defaultLabelName === "") {
                throw new InvalidArgumentError("Default label name must not be empty");
              }
              const label = await tx
                .select({ archive_time: labels.archive_time })
                .from(labels)
                .where(and(eq(labels.module_id, mod.id), eq(labels.name, value.defaultLabelName)))
                .get();
              if (label && label.archive_time !== null) {
                throw new FailedPreconditionError(
                  "Cannot set an archived label as the default label",
                );
              }
            }
            const saved = (await tx
              .update(modules)
              .set({
                visibility: value.visibility ?? mod.visibility,
                deprecated:
                  value.deprecated === undefined ? mod.deprecated : Number(value.deprecated),
                description: value.description ?? mod.description,
                url: value.url ?? mod.url,
                default_label_name: value.defaultLabelName ?? mod.default_label_name,
                update_time: Date.now(),
              })
              .where(eq(modules.id, mod.id))
              .returning()
              .get())!;
            updated.push({ ...saved, slug: mod.slug });
          }
          return updated;
        },
        { behavior: "immediate" },
      );
    },
    async deleteModules(moduleRefs: (ModuleRef | undefined)[], authorize: Authorize) {
      const targets: ModuleRow[] = [];
      for (const ref of moduleRefs) {
        const mod = await refs.module(ref);
        await authorize({ action: "module.delete", ...moduleTarget(mod) });
        targets.push(mod);
      }
      const prefixes = await db.transaction(
        async (tx) => {
          const refs = createRefs(tx);
          for (const mod of targets) await recheckModule(refs, mod);
          const deletion = new Set(targets.map((mod) => mod.id));
          const prefixes: string[] = [];
          const source = alias(commits, "source");
          for (const mod of targets) {
            const dependents = await tx
              .selectDistinct({ module_id: source.module_id })
              .from(commitDependencies)
              .innerJoin(source, eq(source.id, commitDependencies.commit_id))
              .innerJoin(commits, eq(commits.id, commitDependencies.dep_commit_id))
              .where(eq(commits.module_id, mod.id))
              .all();
            if (dependents.some((dependent) => !deletion.has(dependent.module_id))) {
              throw new FailedPreconditionError("Module is referenced by another module");
            }
          }
          for (const mod of targets) {
            for (const { id } of await tx
              .select({ id: commits.id })
              .from(commits)
              .where(eq(commits.module_id, mod.id))
              .all()) {
              prefixes.push(commitPrefix(mod, id));
            }
            await tx.delete(modules).where(eq(modules.id, mod.id)).run();
          }
          return prefixes;
        },
        { behavior: "immediate" },
      );
      for (const prefix of prefixes) {
        await blobs
          .deletePrefix(prefix)
          .catch(() => log("error", { event: "blob_cleanup_failed", prefix }));
      }
    },
  };
}
