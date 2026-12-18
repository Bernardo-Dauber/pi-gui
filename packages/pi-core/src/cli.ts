#!/usr/bin/env node
import { parseDataDirArgument, parseSocketArgument } from "./cli-args.js";
import { startPiCoreServer, type PiCoreServer } from "./server.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const explicitSocket = parseSocketArgument(argv);
  const explicitDataDir = parseDataDirArgument(argv);
  let server: PiCoreServer | undefined;
  let stopping = false;
  let signalDuringStartup = false;

  const exitAfterClose = (currentServer: PiCoreServer): void => {
    currentServer
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error(`pi-core failed to shut down: ${errorMessage(error)}`);
        process.exit(1);
      });
  };

  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    if (server === undefined) {
      signalDuringStartup = true;
      return;
    }
    exitAfterClose(server);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  server = await startPiCoreServer({
    ...(explicitSocket === undefined ? {} : { socketPath: explicitSocket }),
    ...(explicitDataDir === undefined ? {} : { dataDir: explicitDataDir }),
  });
  if (signalDuringStartup) {
    exitAfterClose(server);
    return;
  }
  console.log(`pi-core listening ${server.socketPath}`);
}

main().catch((error: unknown) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
