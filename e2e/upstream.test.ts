import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { operator, proto, startRegistry } from "./helpers.js";

test("Buf locks and builds an upstream dependency, then pushes a private local consumer", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-upstream-cli-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sourceDir = join(root, "source");
  const localDir = join(root, "local");
  await mkdir(sourceDir);
  await mkdir(localDir);
  const consumerDir = join(localDir, "workspace");
  await mkdir(consumerDir);
  const source = await startRegistry(t, sourceDir, "embedded Node", "static", "fs", { plainHttp: true });
  const base = `${source.host}/hidden/base`;
  const baseDir = join(sourceDir, "base");
  await mkdir(baseDir);
  await source.buf(["registry", "module", "create", base]);
  await writeFile(join(baseDir, "buf.yaml"), `version: v2\nmodules:\n  - path: .\n    name: ${base}\n`);
  await writeFile(join(baseDir, "base.proto"), 'syntax = "proto3"; package base.v1; message Base {}');
  const basePush = await source.buf(["push"], { cwd: baseDir });
  const baseCommit = basePush.stdout.match(/:([0-9a-f]{32})\s*$/)?.[1];
  expect(baseCommit, basePush.stdout).toBeDefined();

  const dependency = `${source.host}/upstream/widgets`;
  const widgetsDir = join(sourceDir, "widgets");
  await mkdir(widgetsDir);
  await source.buf(["registry", "module", "create", dependency]);
  await writeFile(join(widgetsDir, "buf.yaml"), `version: v2\nmodules:\n  - path: .\n    name: ${dependency}\ndeps:\n  - ${base}\n`);
  await writeFile(join(widgetsDir, "widget.proto"), proto.replace(
    "message Widget {}", 'import "base.proto"; message Widget { base.v1.Base base = 1; }',
  ));
  await source.buf(["dep", "update"], { cwd: widgetsDir });
  const { stdout } = await source.buf(["push"], { cwd: widgetsDir });
  const commit = stdout.match(/:([0-9a-f]{32})\s*$/)?.[1];
  expect(commit, stdout).toBeDefined();

  const local = await startRegistry(t, localDir, "Bun server", "static", "fs", {
    plainHttp: true,
    upstream: {
      url: `http://${source.host}`, allow: ["upstream"], token: operator,
    },
  });
  const consumer = `${local.host}/example/consumer`;
  const cached = `${local.host}/upstream/widgets`;
  await local.buf(["registry", "module", "create", consumer, "--visibility", "private"]);
  await writeFile(join(consumerDir, "buf.yaml"), `version: v2\nmodules:\n  - path: .\n    name: ${consumer}\ndeps:\n  - ${cached}\n`);
  await writeFile(
    join(consumerDir, "consumer.proto"),
    'syntax = "proto3"; package consumer.v1; import "widget.proto"; message Consumer { example.v1.Widget widget = 1; }',
  );

  await local.buf(["dep", "update"], { cwd: consumerDir });
  const lock = await readFile(join(consumerDir, "buf.lock"), "utf8");
  expect(lock).toContain(`commit: ${commit}`);
  expect(lock).toContain(`commit: ${baseCommit}`);
  await rm(join(localDir, "cache"), { recursive: true, force: true });
  await local.buf(["build"], { cwd: consumerDir });
  await local.buf(["push"], { cwd: consumerDir });
  await rm(join(localDir, "cache"), { recursive: true, force: true });
  await local.buf(["build", consumer]);
  const db = new DatabaseSync(join(localDir, "registry.db"), { readOnly: true });
  try {
    const dependencies = db.prepare(`
      SELECT dep_commit_id FROM commit_dependencies
      JOIN commits ON commits.id = commit_dependencies.commit_id
      JOIN modules ON modules.id = commits.module_id
      WHERE modules.name = 'consumer'
    `).all().map(({ dep_commit_id }) => dep_commit_id);
    expect(dependencies).toContain(commit);
    expect(dependencies).toContain(baseCommit);
    expect(db.prepare("SELECT visibility FROM modules WHERE name = 'consumer'").get()?.visibility).toBe(2);
  } finally {
    db.close();
  }
});
