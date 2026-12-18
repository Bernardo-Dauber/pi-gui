import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { JsonRpcClientError, connect, resolveSocketPath } from "../dist/index.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = path.join(packageRoot, "dist/cli.js");
const clientCliPath = path.join(packageRoot, "dist/client-cli.js");

interface ServerHandle {
  child: ChildProcessWithoutNullStreams;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stdout(): string;
  stderr(): string;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function recordOf(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-core-test-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function launchServer(
  socketPath: string,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<ServerHandle> {
  const env = envOverrides ?? { ...process.env, PI_CORE_SOCKET: socketPath };
  const child = spawn(process.execPath, [cliPath], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const marker = `pi-core listening ${socketPath}\n`;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for listen line. stdout=${stdout} stderr=${stderr}`));
    }, 5000);
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (!settled && stdout.includes(marker)) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    });
    exit.then(
      ({ code, signal }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(`pi-core exited before listening (code=${code}, signal=${signal}): ${stderr}`),
        );
      },
      () => undefined,
    );
  });
  return { child, exit, stdout: () => stdout, stderr: () => stderr };
}

async function killServer(handle: ServerHandle): Promise<void> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    handle.child.kill("SIGKILL");
  }
  await handle.exit;
}

function runToExit(
  script: string,
  env: NodeJS.ProcessEnv,
  args: string[] = [],
): Promise<ProcessResult> {
  const child = spawn(process.execPath, [script, ...args], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out running ${script}: stdout=${stdout} stderr=${stderr}`));
    }, 5000);
    child.once("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function connectRaw(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", (error: Error) => reject(error));
  });
}

function readLine(socket: net.Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out reading line: ${buffer}`));
    }, 5000);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        cleanup();
        resolve(buffer.slice(0, newline));
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error(`Connection closed before line: ${buffer}`));
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

async function expectRpcError(promise: Promise<unknown>, code: number): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    if (!(error instanceof JsonRpcClientError)) return false;
    assert.equal(error.code, code);
    return true;
  });
}

await test("resolves default socket under XDG_RUNTIME_DIR or /tmp fallback", async () => {
  await withTempDir(async (dir) => {
    assert.equal(
      resolveSocketPath({ XDG_RUNTIME_DIR: dir }),
      path.join(dir, "pi-core", "pi-core.sock"),
    );
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    assert.equal(
      resolveSocketPath({ XDG_RUNTIME_DIR: path.join(dir, "missing") }),
      path.join("/tmp", `pi-core-${uid}`, "pi-core.sock"),
    );
    assert.equal(
      resolveSocketPath({ PI_CORE_SOCKET: "/custom/sock", XDG_RUNTIME_DIR: dir }),
      "/custom/sock",
    );
  });
});

await test("connects, performs hello handshake and ping", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const server = await launchServer(socketPath);
    try {
      const client = await connect(socketPath);
      try {
        const hello = await client.hello(1);
        assert.equal(hello.protocolVersion, 1);
        assert.equal(hello.maxMessageBytes, 8 * 1024 * 1024);
        assert.equal(typeof hello.coreVersion, "string");
        assert.deepEqual(await client.ping(), { pong: true });
      } finally {
        await client.close();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("rejects incompatible protocol versions with a JSON-RPC error", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const server = await launchServer(socketPath);
    try {
      const client = await connect(socketPath);
      try {
        await expectRpcError(client.hello(2), -32001);
        await expectRpcError(client.request("hello", {}), -32602);
      } finally {
        await client.close();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("returns method-not-found for unknown methods and parse errors for invalid JSON", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const server = await launchServer(socketPath);
    try {
      const client = await connect(socketPath);
      try {
        await expectRpcError(client.request("does-not-exist"), -32601);
      } finally {
        await client.close();
      }

      const socket = await connectRaw(socketPath);
      try {
        const responseLine = readLine(socket);
        socket.write("{not json\n");
        const response = recordOf(JSON.parse(await responseLine) as unknown);
        assert.equal(response.id, null);
        const error = recordOf(response.error);
        assert.equal(error.code, -32700);
      } finally {
        socket.destroy();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("rejects oversized frames with a JSON-RPC error and closes the connection", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const server = await launchServer(socketPath);
    try {
      const socket = await connectRaw(socketPath);
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      try {
        const responseLine = readLine(socket);
        socket.write(Buffer.alloc(8 * 1024 * 1024 + 2048, 0x61));
        const response = recordOf(JSON.parse(await responseLine) as unknown);
        assert.equal(response.id, null);
        const error = recordOf(response.error);
        assert.equal(error.code, -32002);
        assert.equal(recordOf(error.data).maxMessageBytes, 8 * 1024 * 1024);
        await closed;
      } finally {
        socket.destroy();
      }

      const client = await connect(socketPath);
      try {
        assert.deepEqual(await client.ping(), { pong: true });
      } finally {
        await client.close();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("removes a stale orphan socket before listening", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const orphan = await launchServer(socketPath);
    orphan.child.kill("SIGKILL");
    const orphanExit = await orphan.exit;
    assert.equal(orphanExit.signal, "SIGKILL");
    assert.equal((await lstat(socketPath)).isSocket(), true);

    const server = await launchServer(socketPath);
    try {
      assert.equal((await lstat(socketPath)).isSocket(), true);
      const client = await connect(socketPath);
      try {
        assert.deepEqual(await client.ping(), { pong: true });
      } finally {
        await client.close();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("refuses to start a second instance without deleting the live socket", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const server = await launchServer(socketPath);
    try {
      const result = await runToExit(cliPath, { ...process.env, PI_CORE_SOCKET: socketPath });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /already running/i);
      assert.equal((await lstat(socketPath)).isSocket(), true);
      const client = await connect(socketPath);
      try {
        assert.deepEqual(await client.ping(), { pong: true });
      } finally {
        await client.close();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("shuts down gracefully on SIGTERM and SIGINT, removing the socket with exit code 0", async () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    await withTempDir(async (dir) => {
      const socketPath = path.join(dir, "pi-core.sock");
      const server = await launchServer(socketPath);
      const client = await connect(socketPath);
      try {
        assert.deepEqual(await client.ping(), { pong: true });
        server.child.kill(signal);
        const result = await server.exit;
        assert.equal(result.code, 0);
        assert.equal(result.signal, null);
        await assert.rejects(lstat(socketPath), /ENOENT/);
      } finally {
        await client.close();
        await killServer(server);
      }
    });
  }
});

await test("shuts down cleanly when SIGTERM arrives during startup", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await withTempDir(async (dir) => {
      const socketPath = path.join(dir, "pi-core.sock");
      const child = spawn(process.execPath, [cliPath], {
        env: { ...process.env, PI_CORE_SOCKET: socketPath },
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once("exit", (code, signal) => {
            exited = { code, signal };
            resolve({ code, signal });
          });
        },
      );
      try {
        const deadline = Date.now() + 5000;
        for (;;) {
          if (exited !== undefined) {
            throw new Error(
              `pi-core exited before listening (code=${exited.code}, signal=${exited.signal}): ${stderr}`,
            );
          }
          try {
            const socket = await connectRaw(socketPath);
            socket.destroy();
            break;
          } catch (error) {
            if (Date.now() >= deadline) {
              throw new Error(`Timed out waiting for socket: ${String(error)} stderr=${stderr}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
        }
        child.kill("SIGTERM");
        const result = await exit;
        assert.equal(result.code, 0, stderr);
        assert.equal(result.signal, null, stderr);
        await assert.rejects(lstat(socketPath), /ENOENT/);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exit;
      }
    });
  }
});

await test("uses mode 0700 for the default directory and 0600 for the socket", async () => {
  await withTempDir(async (runtimeDir) => {
    const socketPath = path.join(runtimeDir, "pi-core", "pi-core.sock");
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: runtimeDir };
    delete env.PI_CORE_SOCKET;
    const server = await launchServer(socketPath, env);
    try {
      assert.equal((await stat(path.dirname(socketPath))).mode & 0o777, 0o700);
      assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
      const client = await connect(socketPath);
      try {
        assert.deepEqual(await client.ping(), { pong: true });
      } finally {
        await client.close();
      }
    } finally {
      await killServer(server);
    }
  });
});

await test("client CLI performs hello and ping, prints the result and exits cleanly", async () => {
  await withTempDir(async (dir) => {
    const socketPath = path.join(dir, "pi-core.sock");
    const server = await launchServer(socketPath);
    try {
      const result = await runToExit(clientCliPath, {
        ...process.env,
        PI_CORE_SOCKET: socketPath,
      });
      assert.equal(result.code, 0, result.stderr);
      const output = recordOf(JSON.parse(result.stdout) as unknown);
      assert.equal(recordOf(output.hello).protocolVersion, 1);
      assert.deepEqual(output.ping, { pong: true });
    } finally {
      await killServer(server);
    }
  });
});
