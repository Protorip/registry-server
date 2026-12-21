import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runServer, reportStartupError } from "./server-runner.js";
export { logDbEvent } from "./server-runner.js";

const isMain =
  import.meta.main ??
  (process.argv[1] !== undefined &&
    pathToFileURL(resolve(process.argv[1])).href === import.meta.url);

if (isMain) {
  try {
    const driver = "Bun" in globalThis ? await import("./bun.js") : await import("./node.js");
    await runServer(driver, process.argv.slice(2));
  } catch (error) {
    reportStartupError(error);
  }
}
