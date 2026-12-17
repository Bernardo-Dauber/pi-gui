import { existsSync, statSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  CORE_VERSION,
  JSON_RPC_ERRORS,
  MAX_MESSAGE_BYTES,
  NdjsonDecoder,
  PROTOCOL_VERSION,
} from "./protocol.js";

export interface StartPiCoreServerOptions {
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PiCoreServer {
  socketPath: string;
  close(): Promise<void>;
}

type JsonRpcId = string | number | null;

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

export function resolveSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CORE_SOCKET?.trim();
  if (override) return override;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir && existsSync(runtimeDir) && statSync(runtimeDir).isDirectory()) {
    return path.join(runtimeDir, "pi-core", "pi-core.sock");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join("/tmp", `pi-core-${uid}`, "pi-core.sock");
}

async function ensureSocketDirectory(dir: string, secureExisting: boolean): Promise<void> {
  let exists = true;
  try {
    const stats = await lstat(dir);
    if (!stats.isDirectory()) throw new Error(`Socket directory is not a directory: ${dir}`);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
    exists = false;
  }
  if (!exists) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!exists || secureExisting) await chmod(dir, 0o700);
}

function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.connect(socketPath);
    let settled = false;
    probe.once("connect", () => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: Error) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      if (hasCode(error, "ECONNREFUSED") || hasCode(error, "ENOENT")) resolve(false);
      else reject(error);
    });
    probe.once("close", () => {
      if (settled) return;
      settled = true;
      resolve(false);
    });
  });
}

async function prepareSocketPath(
  socketPath: string,
  secureExistingDirectory: boolean,
): Promise<void> {
  await ensureSocketDirectory(path.dirname(socketPath), secureExistingDirectory);
  let stats;
  try {
    stats = await lstat(socketPath);
  } catch (error: unknown) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  if (!stats.isSocket()) {
    throw new Error(`Refusing to replace non-socket path: ${socketPath}`);
  }
  if (await probeSocket(socketPath)) {
    throw new Error(`pi-core is already running at ${socketPath}`);
  }
  try {
    await unlink(socketPath);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function removeSocketFile(socketPath: string): void {
  try {
    unlinkSync(socketPath);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown) {
  return data === undefined
    ? { jsonrpc: "2.0", id, error: { code, message } }
    : { jsonrpc: "2.0", id, error: { code, message, data } };
}

function readProtocolVersion(params: unknown): number | undefined {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return undefined;
  const value = (params as Record<string, unknown>).protocolVersion;
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function handleRequest(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const rawId = message.id;
  const id: JsonRpcId =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return errorResponse(id, JSON_RPC_ERRORS.invalidRequest, "Invalid Request");
  }
  const respond = (result: unknown) => (hasId ? { jsonrpc: "2.0", id, result } : undefined);
  const fail = (code: number, text: string, data?: unknown) =>
    hasId ? errorResponse(id, code, text, data) : undefined;

  const method = message.method;
  if (method === "ping" || method === "app:ping") {
    return respond({ pong: true });
  }
  if (method === "hello" || method === "pi-gui:handshake") {
    const protocolVersion = readProtocolVersion(message.params);
    if (protocolVersion === undefined) {
      return fail(JSON_RPC_ERRORS.invalidParams, "Invalid params");
    }
    if (protocolVersion !== PROTOCOL_VERSION) {
      return fail(JSON_RPC_ERRORS.versionNotSupported, "Unsupported protocol version", {
        supported: PROTOCOL_VERSION,
      });
    }
    return respond({
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: CORE_VERSION,
      maxMessageBytes: MAX_MESSAGE_BYTES,
      capabilities: [],
    });
  }
  return fail(JSON_RPC_ERRORS.methodNotFound, "Method not found");
}

export async function startPiCoreServer(
  options: StartPiCoreServerOptions = {},
): Promise<PiCoreServer> {
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? resolveSocketPath(env);
  const secureExistingDirectory = options.socketPath === undefined && !env.PI_CORE_SOCKET?.trim();
  await prepareSocketPath(socketPath, secureExistingDirectory);

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const queue: string[] = [];
    let waitingDrain = false;
    let ending = false;

    const flushOutgoing = (): void => {
      if (waitingDrain || socket.destroyed) return;
      while (queue.length > 0) {
        const frame = queue.shift();
        if (frame === undefined) break;
        if (!socket.write(frame)) {
          waitingDrain = true;
          socket.once("drain", () => {
            waitingDrain = false;
            flushOutgoing();
          });
          return;
        }
      }
      if (ending && !socket.writableEnded) {
        socket.end(() => {
          socket.destroy();
        });
      }
    };

    const send = (message: Record<string, unknown>): void => {
      if (socket.destroyed || socket.writableEnded || ending) return;
      queue.push(`${JSON.stringify(message)}\n`);
      flushOutgoing();
    };

    const endAfterFlush = (): void => {
      ending = true;
      if (queue.length === 0 && !waitingDrain) {
        if (!socket.writableEnded) socket.end();
      } else {
        flushOutgoing();
      }
    };

    const processLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        send(errorResponse(null, JSON_RPC_ERRORS.parseError, "Parse error"));
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        send(errorResponse(null, JSON_RPC_ERRORS.invalidRequest, "Invalid Request"));
        return;
      }
      const response = handleRequest(parsed as Record<string, unknown>);
      if (response !== undefined) send(response);
    };

    const decoder = new NdjsonDecoder(MAX_MESSAGE_BYTES, processLine, () => {
      send(
        errorResponse(null, JSON_RPC_ERRORS.messageTooLarge, "Message too large", {
          maxMessageBytes: MAX_MESSAGE_BYTES,
        }),
      );
      endAfterFlush();
    });

    socket.on("data", (chunk: Buffer) => decoder.push(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      queue.length = 0;
      sockets.delete(socket);
    });
  });

  const previousUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(socketPath);
    });
  } finally {
    process.umask(previousUmask);
  }
  await chmod(socketPath, 0o600);
  server.on("error", (error: Error) => {
    console.error(`pi-core server error: ${error.message}`);
  });

  let closed = false;
  return {
    socketPath,
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          removeSocketFile(socketPath);
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
