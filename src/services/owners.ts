import { and, eq } from "drizzle-orm";
import type { Authorize } from "../auth.js";
import { required, type RegistryDb } from "../db.js";
import { modules } from "../schema.js";
import { createRefs, PUBLIC_MODULE_VISIBILITY, type OwnerRef } from "./refs.js";

export function createOwners(db: RegistryDb) {
  const refs = createRefs(db);
  return {
    async getOwners(ownerRefs: (OwnerRef | undefined)[], authorize: Authorize) {
      await authorize({ action: "owner.read" });
      const owners = [];
      for (const ref of ownerRefs) {
        const match = await refs.owner(ref);
        if (!match) await authorize({ action: "owner.read", visibility: "private" });
        const owner = required(match, "Owner not found");
        const publicModule = await db
          .select({ id: modules.id })
          .from(modules)
          .where(and(eq(modules.scope_id, owner.id), eq(modules.visibility, PUBLIC_MODULE_VISIBILITY)))
          .get();
        await authorize({
          action: "owner.read",
          scope: owner.slug,
          visibility: publicModule ? "public" : "private",
        });
        owners.push(owner);
      }
      return owners;
    },
  };
}
