import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { operator, proto, startRegistry } from "./helpers.js";

test("older Buf clients can log in, publish, and build from a registry dependency", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-legacy-cli-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { host, buf } = await startRegistry(
    t,
    root,
    "embedded Node",
    "static",
    "fs",
  );
  const version = (await buf(["--version"])).stdout.trim();
  const minor = Number(version.split(".")[1]);
  const module = `${host}/example/widgets`;
  const login = ["registry", "login", host, "--token-stdin"];
  if (minor < 35) login.push("--username", "operator");
  await buf(login, { token: "", input: `${operator}\n` });

  if (minor >= 46) {
    expect(
      (await buf(["registry", "whoami", host], { token: "" })).stdout,
    ).toMatch(/operator/);
  }

  const source = join(root, "source");
  await mkdir(source);
  await writeFile(
    join(source, "buf.yaml"),
    `version: v2\nmodules:\n  - path: .\n    name: ${module}\n`,
  );
  await writeFile(join(source, "widget.proto"), proto);
  if (minor >= 36)
    await buf(["registry", "module", "create", module], { token: "" });
  await buf(
    ["push", ...(minor < 36 ? ["--create"] : []), "--label", "release"],
    {
      cwd: source,
      token: "",
    },
  );
  if (minor >= 36) {
    const labelCommand =
      minor >= 47 ? ["registry", "module", "label"] : ["registry", "label"];
    await buf([...labelCommand, "info", `${module}:release`], { token: "" });
  }

  const consumer = join(root, "consumer");
  await mkdir(consumer);
  await writeFile(
    join(consumer, "buf.yaml"),
    `version: v2\ndeps:\n  - ${module}:release\n`,
  );
  await writeFile(
    join(consumer, "consumer.proto"),
    'syntax = "proto3"; package consumer.v1; import "widget.proto"; message Consumer { example.v1.Widget widget = 1; }',
  );
  await buf(["dep", "update"], { cwd: consumer, token: "" });
  expect(await readFile(join(consumer, "buf.lock"), "utf8")).toMatch(
    /digest: b5:[0-9a-f]{128}/,
  );
  await buf(["build"], { cwd: consumer, token: "" });
});
