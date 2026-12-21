import * as driver from "./bun.js";
import { dispatchCli, healthcheck } from "./cli.js";
import { runServer, reportStartupError } from "./server-runner.js";
import { runTokensCli } from "./tools/tokens-runner.js";
import { runMigrateCli } from "./tools/migrate-runner.js";
import { runMirrorCli, usage } from "./tools/mirror-runner.js";

try {
  await dispatchCli(process.argv.slice(2), {
    serve: (args) => runServer(driver, args).catch(reportStartupError),
    tokens: (args) => runTokensCli(args, "registry-server tokens"),
    migrate: (args) => runMigrateCli(driver, args, "registry-server migrate"),
    mirror: async (args) => {
      try {
        process.exitCode = await runMirrorCli(args, undefined, "registry-server mirror");
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        console.error(usage.replaceAll("node dist/tools/mirror.mjs", "registry-server mirror"));
        process.exitCode = 1;
      }
    },
    healthcheck: async () => { process.exitCode = await healthcheck(); },
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
