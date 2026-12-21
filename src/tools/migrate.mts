import { runMigrateCli } from "./migrate-runner.js";
const driver = "Bun" in globalThis ? await import("../bun.js") : await import("../node.js");
await runMigrateCli(driver, process.argv.slice(2));
