type Command = (args: string[]) => unknown;
type Commands = Record<"serve" | "tokens" | "migrate" | "mirror" | "healthcheck", Command>;

export async function dispatchCli(argv: string[], commands: Commands, output = console.log) {
  const [command = "serve", ...args] = argv;
  switch (command) {
    case "--help":
    case "-h":
    case "serve":
    case "healthcheck":
      if (args.length) throw new Error(`Unexpected arguments for ${command}`);
      if (command === "--help" || command === "-h") {
        output("Usage: registry-server [serve | tokens | migrate | mirror | healthcheck]\nRun with no arguments to start the server.");
        return;
      }
      return commands[command](args);
    case "tokens":
    case "migrate":
    case "mirror":
      return commands[command](args);
    default:
      throw new Error(`Unknown command: ${command}. See --help.`);
  }
}

export async function healthcheck(port = process.env.PORT, request: (url: string) => Promise<Response> = fetch): Promise<number> {
  try {
    const response = await request(`http://127.0.0.1:${port?.trim() || 8080}/healthz`);
    return response.ok && (await response.json()).status === "ok" ? 0 : 1;
  } catch {
    return 1;
  }
}
