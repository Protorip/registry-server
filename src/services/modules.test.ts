import { expect, test } from "vitest";
import { FailedPreconditionError, InvalidArgumentError, PermissionDeniedError } from "../errors.js";
import { assignLabel, createLabels } from "./labels.js";
import { createModules } from "./modules.js";
import { createBlobStore } from "../storage.js";
import { actor, seedCommits } from "./test-fixtures.js";

test("UpdateModules accepts only nonempty, unarchived default label names", async (t) => {
  const db = await seedCommits(t, { a: "widgets" });
  const labels = createLabels(db);
  const archived = await assignLabel(db, "widgets", "archived", "a", "operator", 1);
  await labels.archiveLabels([{ case: "id", value: archived.id }], actor);
  await assignLabel(db, "widgets", "active", "a", "operator", 1);

  const service = createModules(
    db,
    createBlobStore({ type: "fs", rootDir: "." }),
    [],
    false,
    () => {},
  );
  const moduleRef = { case: "id", value: "widgets" } as const;
  const update = (defaultLabelName: string) =>
    service.updateModules([{ moduleRef, defaultLabelName }], actor);
  for (const name of ["active", "future"]) {
    const [updated] = await update(name);
    expect(updated.default_label_name).toBe(name);
  }
  await expect(update("")).rejects.toThrow(InvalidArgumentError);
  await expect(update("archived")).rejects.toThrow(
    expect.objectContaining({
      constructor: FailedPreconditionError,
      message: "Cannot set an archived label as the default label",
    }),
  );
});

test("UpdateModules authorizes against visibility changes earlier in the batch", async (t) => {
  const db = await seedCommits(t, { a: "widgets" });
  const service = createModules(
    db,
    createBlobStore({ type: "fs", rootDir: "." }),
    undefined,
    true,
    () => {},
  );
  const moduleRef = { case: "id", value: "widgets" } as const;
  await expect(service.updateModules(
    [{ moduleRef, visibility: 2 }, { moduleRef, description: "changed" }],
    async (request) => {
      if (request.action === "module.update" && request.visibility === "private") throw new PermissionDeniedError("Private module");
    },
  )).rejects.toThrow(PermissionDeniedError);
  const [module] = await service.getModules([moduleRef], actor);
  expect(module.visibility).toBe(1);
  expect(module.description).not.toBe("changed");
});
