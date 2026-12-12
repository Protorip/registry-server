import { expect, test, vi } from "vitest";
import { AbortedError } from "../errors.js";
import type { BlobStore } from "../storage.js";
import { seedCommits } from "./test-fixtures.js";
import { createUpload } from "./uploads.js";

test("an implicit upload aborts and removes staged blobs if the default label changes", async (t) => {
  const db = await seedCommits(t, { seed: "widgets" });
  const stored = new Map<string, Uint8Array>();
  const blobs: BlobStore = {
    async put(key, bytes) { stored.set(key, bytes); },
    async get(key) { return stored.get(key)!; },
    async listPrefix(prefix) { return [...stored.keys()].filter((key) => key.startsWith(prefix)); },
    async deletePrefix(prefix) {
      for (const key of await this.listPrefix(prefix)) stored.delete(key);
    },
    close() {},
  };
  const put = vi.spyOn(blobs, "put");
  const upload = createUpload(db, blobs, undefined, () => {});
  await expect(upload({
    contents: [{
      moduleRef: { case: "id", value: "widgets" },
      scopedLabelRefs: [],
      files: [{ path: "widget.proto", content: Buffer.from('syntax = "proto3"; message Widget {}') }],
      sourceControlUrl: "",
    }],
    depCommitIds: [],
  }, async (request) => {
    await db.run("UPDATE modules SET default_label_name = 'protected' WHERE id = 'widgets'");
    expect(request).toMatchObject({ action: "module.upload", labels: ["main"] });
  }, "registry.example")).rejects.toThrow(AbortedError);

  expect(put).toHaveBeenCalledOnce();
  expect([...stored.keys()]).toEqual([]);
  expect(await db.all("SELECT id FROM commits")).toEqual([{ id: "seed" }]);
  expect(await db.all("SELECT name FROM labels")).toEqual([]);
});
