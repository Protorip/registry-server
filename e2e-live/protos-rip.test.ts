import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { startRegistry } from "../e2e/helpers.js";

const exec = promisify(execFile);
const mirrorTool = fileURLToPath(new URL("../dist/tools/mirror.mjs", import.meta.url));

test("mirror CLI mirrors protos.rip/bufbuild/protovalidate:v1.3.0 into a local registry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-live-mirror-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));

  const target = await startRegistry(t, root, "embedded Node", "static", "fs", {
    plainHttp: true,
    allowPublicModules: false,
  });

  const runMirror = (...args: string[]) =>
    exec(process.execPath, [mirrorTool, ...args], {
      cwd: root,
      timeout: 30_000,
      env: {
        ...process.env,
        BUF_TOKEN: `psr_test-admin-secret@${target.host}`,
      },
    });

  const first = await runMirror(
    "--from",
    "protos.rip/bufbuild/protovalidate:v1.3.0",
    "--to",
    `http://${target.host}`,
  );
  expect(first.stdout).toMatch(/created modules: 1/);
  expect(first.stdout).toMatch(/uploaded commits: 1/);
  expect(first.stdout).toMatch(/skipped \(unchanged\): 0/);
  expect(first.stdout).toMatch(/verified B5 digests: 1/);

  await target.buf(["build", `${target.host}/bufbuild/protovalidate:v1.3.0`]);

  const second = await runMirror(
    "--from",
    "protos.rip/bufbuild/protovalidate:v1.3.0",
    "--to",
    `http://${target.host}`,
  );
  expect(second.stdout).toMatch(/created modules: 0/);
  expect(second.stdout).toMatch(/uploaded commits: 0/);
  expect(second.stdout).toMatch(/skipped \(unchanged\): 1/);
  expect(second.stdout).toMatch(/verified B5 digests: 1/);
});
