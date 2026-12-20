import { parseArgs } from "node:util";
import { ConfigurationError } from "../config.js";
import { databaseConfigFromEnv } from "../db-config.js";

const usage = "Usage: node dist/tools/migrate.mjs [--db <path>]";

try {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      db: { type: "string" },
    },
  });
  if (values.help) {
    console.log(`${usage}

Apply pending registry migrations. For object storage, configure S3_BUCKET or GCS_BUCKET and optionally set DB_BACKEND, DB_BUCKET, or DB_KEY. For a local SQLite file, set --db or DB_PATH. The default file is ./data/registry.db.`);
  } else {
    const driver = "Bun" in globalThis ? await import("../bun.js") : await import("../node.js");
    const dbConfig = values.db
      ? ({ type: "file", path: values.db } as const)
      : databaseConfigFromEnv(process.env);
    if (dbConfig.type !== "file" && dbConfig.consistency === "read-only") {
      throw new ConfigurationError("Cannot run migrations with DB_CONSISTENCY=read-only");
    }
    const database =
      dbConfig.type === "file"
        ? driver.sqlite({ path: dbConfig.path })
        : await driver.puddle(dbConfig.options);
    await database.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(usage);
  process.exitCode = 1;
}
