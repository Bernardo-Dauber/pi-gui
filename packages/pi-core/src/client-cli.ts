#!/usr/bin/env node
import { parseSocketArgument } from "./cli-args.js";
import { connect } from "./client.js";
import { resolveSocketPath } from "./server.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const socketPath = parseSocketArgument(process.argv.slice(2)) ?? resolveSocketPath(process.env);
  const client = await connect(socketPath);
  try {
    const hello = await client.hello();
    const ping = await client.ping();
    console.log(JSON.stringify({ hello, ping }, null, 2));
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
