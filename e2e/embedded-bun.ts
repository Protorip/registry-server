import { allowAll, createRegistryApp, staticTokens, type RegistryConfig } from "@protorip/registry-server";
import { sqlite } from "@protorip/registry-server/bun";

const rawConfig = process.env.REGISTRY_TEST_CONFIG;
if (!rawConfig) throw new Error("REGISTRY_TEST_CONFIG must be set for embedded Bun tests");
const { dbPath, storage, mode, tokens, allowPublicModules } = JSON.parse(rawConfig) as Pick<
  RegistryConfig,
  "storage" | "allowPublicModules"
> & {
  dbPath: string;
  mode: "none" | "static";
  tokens: Parameters<typeof staticTokens>[0]["tokens"];
};
const registry = createRegistryApp({
  database: sqlite({ path: dbPath }),
  storage,
  allowPublicModules: mode === "none" || allowPublicModules,
  authorize:
    mode === "none" ? allowAll() : staticTokens({ tokens, allowPublicReads: allowPublicModules }),
});
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: registry.app.fetch });
console.log(JSON.stringify({ event: "listening", port: server.port }));
process.once("SIGTERM", async () => {
  await server.stop();
  await registry.close();
});
