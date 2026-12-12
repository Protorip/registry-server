import { expect, test, vi } from "vitest";
import { createBlobStore, isMissingBlob } from "./storage.js";

test("uses GCS JSON API media, prefix pagination, and idempotent deletion", async () => {
  const first = "owner/module/a #.proto";
  const second = "owner/module/b.proto";
  const deleted: string[] = [];
  const request = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer registry-token");
    if (method === "POST") {
      expect(url.pathname).toBe("/upload/storage/v1/b/blobs/o");
      expect(url.searchParams.get("uploadType")).toBe("media");
      expect(url.searchParams.get("name")).toBe("registry/" + first);
      expect(init?.body).toEqual(new Uint8Array([1, 2]));
      return Response.json({});
    }
    if (url.pathname === "/storage/v1/b/blobs/o") {
      expect(url.searchParams.get("prefix")).toBe("registry/owner/module/");
      return url.searchParams.get("pageToken") === "next"
        ? Response.json({ items: [{ name: "registry/" + second }] })
        : Response.json({ items: [{ name: "registry/" + first }], nextPageToken: "next" });
    }
    const key = decodeURIComponent(url.pathname.slice("/storage/v1/b/blobs/o/".length));
    if (method === "DELETE") {
      deleted.push(key);
      return new Response(null, { status: key.endsWith(second) ? 404 : 204 });
    }
    expect(url.searchParams.get("alt")).toBe("media");
    return key === "registry/" + first
      ? new Response(new Uint8Array([1, 2]))
      : new Response(null, { status: 404 });
  });
  const storage = createBlobStore({
    type: "gcs",
    bucket: "blobs",
    prefix: "registry/",
    endpoint: "https://storage.example",
    accessToken: "registry-token",
    fetch: request,
  });

  await storage.put(first, new Uint8Array([1, 2]));
  expect(await storage.get(first)).toEqual(new Uint8Array([1, 2]));
  await storage.get("missing").then(
    () => { throw new Error("Expected a missing blob"); },
    (error) => expect(isMissingBlob(error)).toBe(true),
  );
  expect(await storage.listPrefix("owner/module/")).toEqual([first, second]);
  await storage.deletePrefix("owner/module/");
  expect(deleted).toEqual(["registry/" + first, "registry/" + second]);
});

test("shares an expiring metadata access token across concurrent blob requests", async () => {
  let now = 0;
  let tokenRequests = 0;
  const request = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async (input, init) => {
    if (String(input) === "https://metadata.example/token") {
      expect(new Headers(init?.headers).get("Metadata-Flavor")).toBe("Google");
      return Response.json({ access_token: `token-${++tokenRequests}`, expires_in: 120 });
    }
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer token-${tokenRequests}`);
    return new Response("blob");
  });
  const storage = createBlobStore({
    type: "gcs",
    bucket: "blobs",
    endpoint: "https://storage.example",
    metadataUrl: "https://metadata.example/token",
    fetch: request,
    now: () => now,
  });
  await Promise.all([storage.get("a"), storage.get("b")]);
  expect(tokenRequests).toBe(1);
  now = 61_000;
  await storage.get("a");
  expect(tokenRequests).toBe(2);
});
