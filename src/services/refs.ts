import { AbortedError, InvalidArgumentError } from "../errors.js";
import type { Authorize, ModuleVisibilityName } from "../auth.js";
import { and, eq, getTableColumns, isNull } from "drizzle-orm";
import { required, type RegistryDb, type ModuleRow, type LabelRow, type CommitRow } from "../db.js";
import { scopes, modules, labels, commits } from "../schema.js";

export const PUBLIC_MODULE_VISIBILITY = 1;

export type Ref<Name> =
  | { case: "id"; value: string }
  | { case: "name"; value: Name }
  | { case: undefined; value?: undefined };
type ModuleName = { owner: string; module: string };
export type OwnerRef = Ref<string>;
export type ModuleRef = Ref<ModuleName>;
export type LabelRef = Ref<ModuleName & { label: string }>;
export type ResourceRef = Ref<
  ModuleName & {
    child?: { case: "labelName" | "ref"; value: string };
  }
>;
export type ScopedLabelRef = Ref<string>;

export const moduleQuery = (db: RegistryDb) =>
  db
    .select({ ...getTableColumns(modules), slug: scopes.slug })
    .from(modules)
    .innerJoin(scopes, eq(scopes.id, modules.scope_id));

export const namedModule = (owner: string, module: string) => ({
  case: "name" as const,
  value: { owner, module },
});

export function createRefs(db: RegistryDb) {
  async function owner(ref?: OwnerRef) {
    const value = required(ref?.value, "Owner reference required", InvalidArgumentError);
    return db
      .select()
      .from(scopes)
      .where(eq(ref?.case === "id" ? scopes.id : scopes.slug, value))
      .get();
  }

  async function module(ref?: ModuleRef) {
    if (ref?.case === "id") {
      return required(
        await moduleQuery(db).where(eq(modules.id, ref.value)).get(),
        "Module not found",
      );
    }
    const name = required(ref?.value, "Module reference required", InvalidArgumentError);
    return required(
      await moduleQuery(db)
        .where(and(eq(scopes.slug, name.owner), eq(modules.name, name.module)))
        .get(),
      "Module not found",
    );
  }

  async function label(ref?: LabelRef) {
    if (ref?.case === "id") {
      const label = required(
        await db.select().from(labels).where(eq(labels.id, ref.value)).get(),
        "Label not found",
      );
      return { label, mod: await module({ case: "id", value: label.module_id }) };
    }
    const name = required(ref?.value, "Label reference required", InvalidArgumentError);
    const mod = await module(namedModule(name.owner, name.module));
    return {
      mod,
      label: required(
        await db
          .select()
          .from(labels)
          .where(and(eq(labels.module_id, mod.id), eq(labels.name, name.label)))
          .get(),
        "Label not found",
      ),
    };
  }

  const commit = (id: string) => db.select().from(commits).where(eq(commits.id, id)).get();

  async function commitById(id: string) {
    const row = required(await commit(id), "Commit not found");
    return { row, mod: await module({ case: "id", value: row.module_id }) };
  }

  async function resource(
    ref?: ResourceRef,
    resolveDefault = false,
  ): Promise<{ mod: ModuleRow; row?: CommitRow; label?: LabelRow }> {
    if (ref?.case === "id") {
      const id = ref.value;
      const row = await commit(id);
      if (row) return { mod: await module({ case: "id", value: row.module_id }), row };
      const label = await db.select().from(labels).where(eq(labels.id, id)).get();
      if (label) return { ...(await commitById(label.commit_id)), label };
      const mod = await module({ case: "id", value: id });
      return resolveDefault ? byChild(mod, mod.default_label_name, false, true) : { mod };
    }
    const name = required(ref?.value, "Resource reference required", InvalidArgumentError);
    const mod = await module(namedModule(name.owner, name.module));
    if (!name.child?.value && !resolveDefault) return { mod };
    return byChild(
      mod,
      name.child?.value || mod.default_label_name,
      name.child?.case === "ref",
      resolveDefault,
    );
  }

  async function byChild(mod: ModuleRow, child: string, allowCommit: boolean, activeOnly: boolean) {
    if (allowCommit) {
      const row = await commit(child);
      if (row?.module_id === mod.id) return { mod, row };
    }
    const label = required(
      await db
        .select()
        .from(labels)
        .where(
          and(
            eq(labels.module_id, mod.id),
            eq(labels.name, child),
            activeOnly ? isNull(labels.archive_time) : undefined,
          ),
        )
        .get(),
      "Label not found",
    );
    return { ...(await commitById(label.commit_id)), label };
  }

  return { owner, module, label, resource, commitById };
}

export function moduleVisibility(visibility: number): ModuleVisibilityName {
  return visibility === PUBLIC_MODULE_VISIBILITY ? "public" : "private";
}

export function moduleTarget(mod: ModuleRow, visibility = mod.visibility) {
  return {
    scope: mod.slug,
    module: mod.name,
    visibility: moduleVisibility(visibility),
  };
}

export function findModuleLabel(db: RegistryDb, moduleId: string, labelId: string) {
  return db.select().from(labels).where(and(eq(labels.module_id, moduleId), eq(labels.id, labelId))).get();
}

export async function recheckLabel(db: RegistryDb, moduleId: string, labelId: string, name: string) {
  const label = await findModuleLabel(db, moduleId, labelId);
  if (!label || label.name !== name) {
    throw new AbortedError("Label changed during authorization. Retry the request.");
  }
  return label;
}

export async function recheckModule(refs: ReturnType<typeof createRefs>, authorized: ModuleRow) {
  const current = await refs.module({ case: "id", value: authorized.id });
  if (current.visibility !== authorized.visibility) {
    throw new AbortedError("Module visibility changed during authorization. Retry the request.");
  }
  return current;
}

export function createAccess(refs: ReturnType<typeof createRefs>) {
  async function access(authorize: Authorize, mod: ModuleRow) {
    await authorize({ action: "module.read", ...moduleTarget(mod) });
    return mod;
  }

  async function resolve(authorize: Authorize, ref?: ResourceRef, resolveDefault = false) {
    const result = await refs.resource(ref, resolveDefault);
    await access(authorize, result.mod);
    return result;
  }

  return { access, resolve };
}
