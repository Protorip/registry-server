import { NotFoundError, InvalidArgumentError, FailedPreconditionError } from "../errors.js";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Authorize } from "../auth.js";
import {
  newId,
  page,
  required,
  timeOrder,
  type ModuleRow,
  type RegistryDb,
  type PageOptions,
  type TimeOrder,
} from "../db.js";
import { labels, labelEvents } from "../schema.js";
import {
  createAccess,
  createRefs,
  moduleTarget,
  recheckLabel,
  recheckModule,
  type LabelRef,
  type ResourceRef,
} from "./refs.js";

interface ListLabels extends PageOptions {
  resourceRef?: ResourceRef;
  order: TimeOrder;
  nameQuery: string;
  archiveFilter: "all" | "archived" | "unarchived";
  filterByCommitChecks: boolean;
}

interface ListLabelHistory extends PageOptions {
  labelRef?: LabelRef;
  ascending: boolean;
  startCommitId: string;
  filterByCommitChecks: boolean;
}

interface LabelAssignment {
  commitId: string;
  labelRef?: LabelRef;
}

export function createLabels(db: RegistryDb) {
  const refs = createRefs(db);
  const { access, resolve } = createAccess(refs);
  async function setArchive(
    labelRefs: (LabelRef | undefined)[],
    authorize: Authorize,
    archive: boolean,
  ) {
    const targets: { id: string; name: string; mod: ModuleRow; actor: string }[] = [];
    for (const ref of labelRefs) {
      const { label, mod } = await refs.label(ref);
      const result = await authorize({
        action: archive ? "label.archive" : "label.unarchive",
        ...moduleTarget(mod),
        label: label.name,
      });
      targets.push({ id: label.id, name: label.name, mod, actor: result?.actor || "anonymous" });
    }
    await db.transaction(
      async (tx) => {
        const refs = createRefs(tx);
        for (const { id, name, mod: target, actor } of targets) {
          const mod = await recheckModule(refs, target);
          const label = await recheckLabel(tx, mod.id, id, name);
          if (archive && mod.default_label_name === label.name) {
            throw new FailedPreconditionError("Cannot archive the default label");
          }
          if (archive === (label.archive_time !== null)) continue;
          const now = Date.now();
          await tx
            .update(labels)
            .set({
              archive_time: archive ? now : null,
              updated_by_user_id: actor,
              update_time: now,
            })
            .where(eq(labels.id, label.id))
            .run();
          await tx
            .insert(labelEvents)
            .values({
              id: newId(),
              label_id: label.id,
              commit_id: label.commit_id,
              action: archive ? "archive" : "unarchive",
              user_id: actor,
              create_time: now,
            })
            .run();
        }
      },
      { behavior: "immediate" },
    );
  }

  return {
    async getLabels(labelRefs: (LabelRef | undefined)[], authorize: Authorize) {
      const result = [];
      for (const ref of labelRefs) {
        const { label, mod } = await refs.label(ref);
        result.push({ label, mod: await access(authorize, mod) });
      }
      return result;
    },
    async listLabels(req: ListLabels, authorize: Authorize) {
      const { mod, label, row } = await resolve(authorize, req.resourceRef);
      const rows = (
        await db
          .select()
          .from(labels)
          .where(
            and(
              eq(labels.module_id, mod.id),
              label ? eq(labels.id, label.id) : row ? eq(labels.commit_id, row.id) : undefined,
            ),
          )
          .orderBy(...timeOrder(req.order, labels))
          .all()
      ).filter(
        (label) =>
          label.name.includes(req.nameQuery) &&
          (req.archiveFilter === "all" ||
            (req.archiveFilter === "archived"
              ? label.archive_time !== null
              : label.archive_time === null)),
      );
      const result = page(req.filterByCommitChecks ? [] : rows, req);
      return {
        labels: result.values,
        mod,
        nextPageToken: result.nextPageToken,
      };
    },
    async listLabelHistory(req: ListLabelHistory, authorize: Authorize) {
      const { label, mod } = await refs.label(req.labelRef);
      await access(authorize, mod);
      const sort = req.ascending ? asc : desc;
      const rows = await db
        .select({ id: labelEvents.id, commit_id: labelEvents.commit_id })
        .from(labelEvents)
        .where(and(eq(labelEvents.label_id, label.id), eq(labelEvents.action, "assign")))
        .orderBy(sort(labelEvents.create_time), sort(labelEvents.id))
        .all();
      const start = req.startCommitId
        ? rows.findIndex((row) => row.commit_id === req.startCommitId)
        : 0;
      if (start < 0) throw new NotFoundError("Commit not in label history");
      const result = page(req.filterByCommitChecks ? [] : rows.slice(start), req);
      const commits = [];
      for (const row of result.values) commits.push((await refs.commitById(row.commit_id)).row);
      return {
        commits,
        mod,
        nextPageToken: result.nextPageToken,
      };
    },
    async createOrUpdateLabels(
      values: LabelAssignment[],
      authorize: Authorize,
    ) {
      const targets: {
        commitId: string;
        mod: ModuleRow;
        name: string;
        labelId?: string;
        actor: string;
      }[] = [];
      for (const value of values) {
        const { row, mod } = await refs.commitById(value.commitId);
        const ref = required(value.labelRef, "Label ref required", InvalidArgumentError);
        let name: string;
        let labelId: string | undefined;
        if (ref.case === "name") {
          if (ref.value.owner !== mod.slug || ref.value.module !== mod.name) {
            throw new InvalidArgumentError("Label and commit must belong to the same module");
          }
          name = ref.value.label;
        } else {
          const existing = await refs.label(ref);
          if (existing.mod.id !== mod.id) {
            throw new InvalidArgumentError("Label and commit must belong to the same module");
          }
          name = existing.label.name;
          labelId = existing.label.id;
        }
        const result = await authorize({
          action: "label.update",
          ...moduleTarget(mod),
          label: name,
          commitId: row.id,
        });
        targets.push({ commitId: row.id, mod, name, labelId, actor: result?.actor || "anonymous" });
      }
      return db.transaction(
        async (tx) => {
          const refs = createRefs(tx);
          const updated = [];
          for (const { commitId, mod, name, labelId, actor } of targets) {
            await recheckModule(refs, mod);
            await refs.commitById(commitId);
            if (labelId !== undefined) await recheckLabel(tx, mod.id, labelId, name);
            updated.push({
              label: await assignLabel(tx, mod.id, name, commitId, actor, Date.now()),
              mod,
            });
          }
          return updated;
        },
        { behavior: "immediate" },
      );
    },
    async archiveLabels(labelRefs: (LabelRef | undefined)[], authorize: Authorize) {
      await setArchive(labelRefs, authorize, true);
    },
    async unarchiveLabels(labelRefs: (LabelRef | undefined)[], authorize: Authorize) {
      await setArchive(labelRefs, authorize, false);
    },
  };
}

export async function assignLabel(
  db: RegistryDb,
  moduleId: string,
  name: string,
  commit: string,
  actor: string,
  now: number,
) {
  const previous = await db
    .select()
    .from(labels)
    .where(and(eq(labels.module_id, moduleId), eq(labels.name, name)))
    .get();
  if (previous?.commit_id === commit && previous.archive_time === null) return previous;

  const id = previous?.id ?? newId();
  const assignment = {
    archive_time: null,
    commit_id: commit,
    updated_by_user_id: actor,
    update_time: now,
  };
  const label = (await db
    .insert(labels)
    .values({ id, module_id: moduleId, name, create_time: now, ...assignment })
    .onConflictDoUpdate({ target: [labels.module_id, labels.name], set: assignment })
    .returning()
    .get())!;
  await db
    .insert(labelEvents)
    .values({
      id: newId(),
      label_id: id,
      commit_id: commit,
      action: "assign",
      user_id: actor,
      create_time: now,
    })
    .run();
  return label;
}
