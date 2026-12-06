import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { proto, startRegistry } from "./helpers.js";

const exec = promisify(execFile);
const mirrorTool = fileURLToPath(new URL("../dist/tools/mirror.mjs", import.meta.url));

test("mirror CLI migrates modules from buf.yaml and target passes buf build", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-mirror-e2e-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));

  const sourceRoot = join(root, "source");
  const targetRoot = join(root, "target");
  await mkdir(sourceRoot);
  await mkdir(targetRoot);

  const source = await startRegistry(t, sourceRoot, "embedded Node", "static", "fs", {
    plainHttp: true,
  });
  const target = await startRegistry(t, targetRoot, "embedded Node", "static", "fs", {
    plainHttp: true,
    allowPublicModules: false,
  });

  // Seed a dependency + dependent module in source via real buf CLI.
  const depMod = `${source.host}/googleapis/googleapis`;
  const appMod = `${source.host}/acme/widgets`;
  await source.buf(["registry", "module", "create", depMod]);
  await source.buf(["registry", "module", "create", appMod]);

  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "dep"), { recursive: true });
  await mkdir(join(workspace, "app"), { recursive: true });
  await writeFile(
    join(workspace, "buf.yaml"),
    `version: v2\nmodules:\n  - path: dep\n    name: ${depMod}\n  - path: app\n    name: ${appMod}\n`,
  );
  await writeFile(join(workspace, "dep", "widget.proto"), proto);
  await writeFile(
    join(workspace, "app", "service.proto"),
    'syntax = "proto3"; package acme.v1; import "widget.proto"; message App { example.v1.Widget widget = 1; }\n',
  );
  await source.buf(["push"], { cwd: workspace });

  const consumerBufYaml = join(root, "consumer-buf.yaml");
  await writeFile(consumerBufYaml, `version: v2\ndeps:\n  - http://${appMod}\n`);

  const runMirror = (...args: string[]) =>
    exec(process.execPath, [mirrorTool, ...args], {
      cwd: root,
      env: {
        ...process.env,
        BUF_TOKEN: `psr_test-admin-secret@${source.host},psr_test-admin-secret@${target.host}`,
      },
    });

  const help = await runMirror("--help");
  expect(help.stdout).toMatch(/Usage:/);
  expect(help.stdout).toMatch(/Authentication:/);
  expect(help.stdout).toMatch(/BUF_TOKEN/);

  const first = await runMirror(
    "--from-buf-yaml",
    consumerBufYaml,
    "--to",
    `http://${target.host}`,
  );
  expect(first.stdout).toMatch(/created modules: 2/);
  expect(first.stdout).toMatch(/uploaded commits: 2/);
  expect(first.stdout).toMatch(/skipped \(unchanged\): 0/);
  expect(first.stdout).toMatch(/verified B5 digests: 2/);
  expect(first.stdout).toContain(`${target.host}/acme/widgets`);
  expect(first.stdout).toMatch(/buf dep update/);

  // Verify the mirrored module and its transitive dependency build with buf CLI.
  await target.buf(["build", `${target.host}/acme/widgets`]);

  // Cron re-run skips both commits.
  const second = await runMirror(
    "--from-buf-yaml",
    consumerBufYaml,
    "--to",
    `http://${target.host}`,
  );
  expect(second.stdout).toMatch(/uploaded commits: 0/);
  expect(second.stdout).toMatch(/skipped \(unchanged\): 2/);
});
