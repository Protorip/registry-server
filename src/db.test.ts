import { expect, test } from "vitest";
import { page } from "./db.js";
import { InvalidArgumentError } from "./errors.js";

test("pagination resumes after the cursor and rejects an unknown token", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const first = page(rows, { pageSize: 2, pageToken: "" });
  expect(first).toStrictEqual({ values: rows.slice(0, 2), nextPageToken: "b" });
  expect(page(rows, { pageSize: 2, pageToken: first.nextPageToken })).toStrictEqual({
    values: rows.slice(2),
    nextPageToken: "",
  });
  expect(() => page(rows, { pageSize: 2, pageToken: "missing" })).toThrow(InvalidArgumentError);
});

test("the cache migration preserves an existing commit graph and its label history", async (t) => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const { createHash } = await import("node:crypto");
  const { sqlite } = await import("./node.js");
  const root = await mkdtemp(join(tmpdir(), "registry-cache-migration-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "registry.db");
  const initial = await readFile(new URL("../drizzle/0000_initial.sql", import.meta.url), "utf8");
  const previous = new DatabaseSync(path);
  try {
    previous.exec(initial);
    previous.exec(`
      CREATE TABLE __protorip_registry_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric);
      INSERT INTO scopes VALUES ('s', 'acme', 'acme', 1, 1);
      INSERT INTO modules VALUES ('m', 's', 'widgets', 2, 0, 'main', NULL, NULL, 1, 1);
      INSERT INTO commits VALUES ('base', 'm', 1, 'digest-1', NULL, NULL, 1);
      INSERT INTO commits VALUES ('head', 'm', 1, 'digest-2', NULL, NULL, 2);
      INSERT INTO labels VALUES ('label', 'm', 'main', 'head', NULL, NULL, 1, 2);
      INSERT INTO label_events VALUES ('event-1', 'label', 'base', 'assign', NULL, 1);
      INSERT INTO label_events VALUES ('event-2', 'label', 'head', 'assign', NULL, 2);
      INSERT INTO commit_dependencies VALUES ('head', 'base', 'registry', 'acme', 'widgets', 'digest-1');
    `);
    previous.prepare("INSERT INTO __protorip_registry_migrations (hash, created_at) VALUES (?, ?)")
      .run(createHash("sha256").update(initial).digest("hex"), 1763856000000);
  } finally {
    previous.close();
  }
  await sqlite(path).close();
  const next = new DatabaseSync(path, { readOnly: true });
  try {
    expect(next.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(next.prepare("SELECT dep_commit_id FROM commit_dependencies WHERE commit_id = 'head'").get()?.dep_commit_id)
      .toBe("base");
    expect(next.prepare("SELECT commit_id FROM label_events ORDER BY create_time").all().map(({ commit_id }) => commit_id))
      .toEqual(["base", "head"]);
    expect(next.prepare("SELECT upstream_origin FROM modules").get()?.upstream_origin).toBeNull();
  } finally {
    next.close();
  }
});
