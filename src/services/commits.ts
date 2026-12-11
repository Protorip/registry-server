import { and, eq } from "drizzle-orm";
import type { Authorize } from "../auth.js";
import {
  page,
  required,
  timeOrder,
  type RegistryDb,
  type PageOptions,
  type TimeOrder,
  type CommitRow,
  type ModuleRow,
} from "../db.js";
import { commits, commitDependencies } from "../schema.js";
import { createAccess, createRefs, type ResourceRef } from "./refs.js";

export function createCommits(db: RegistryDb) {
  const refs = createRefs(db);
  const { access, resolve } = createAccess(refs);
  return {
    async getCommits(resourceRefs: (ResourceRef | undefined)[], authorize: Authorize) {
      const result = [];
      for (const ref of resourceRefs) {
        const { row, mod } = await resolve(authorize, ref, true);
        result.push({ row: required(row, "Commit not found"), mod });
      }
      return result;
    },
    async listCommits(
      req: PageOptions & { resourceRef?: ResourceRef; order: TimeOrder; idQuery: string },
      authorize: Authorize,
    ) {
      const { mod, row } = await resolve(authorize, req.resourceRef);
      const rows = (
        await db
          .select()
          .from(commits)
          .where(and(eq(commits.module_id, mod.id), row ? eq(commits.id, row.id) : undefined))
          .orderBy(...timeOrder(req.order, commits))
          .all()
      ).filter((row) => row.id.includes(req.idQuery.toLowerCase()));
      const result = page(rows, req);
      return {
        commits: result.values,
        mod,
        nextPageToken: result.nextPageToken,
      };
    },
    async getResources(resourceRefs: (ResourceRef | undefined)[], authorize: Authorize) {
      const result = [];
      for (const ref of resourceRefs) result.push(await resolve(authorize, ref));
      return result;
    },
    async getGraph(resourceRefs: (ResourceRef | undefined)[], authorize: Authorize) {
      const queue = [];
      for (const ref of resourceRefs) {
        const { row, mod } = await resolve(authorize, ref, true);
        queue.push({ mod, row: required(row, "Commit not found") });
      }
      const commits = new Map<string, { row: CommitRow; mod: ModuleRow }>();
      const edges = [];
      for (const { row, mod } of queue) {
        if (commits.has(row.id)) continue;
        await access(authorize, mod);
        commits.set(row.id, { row, mod });
        for (const dep of await db
          .select({ dep_commit_id: commitDependencies.dep_commit_id })
          .from(commitDependencies)
          .where(eq(commitDependencies.commit_id, row.id))
          .all()) {
          edges.push({ fromCommitId: row.id, toCommitId: dep.dep_commit_id });
          queue.push(await refs.commitById(dep.dep_commit_id));
        }
      }
      return { commits: [...commits.values()], edges };
    },
  };
}
