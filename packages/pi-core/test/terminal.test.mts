import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  JsonRpcClientError,
  TERMINAL_REPLAY_BUFFER_LENGTH,
  connect,
  startPiCoreServer,
  type PiCoreClient,
  type PiCoreServer,
  type TerminalPanelSnapshot,
} from "../dist/index.js";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-core-terminal-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface ServerHandle {
  readonly server: PiCoreServer;
  readonly client: PiCoreClient;
  readonly workspaceId: string;
  readonly socketPath: string;
  readonly agentDir: string;
}

async function launchServer(dir: string): Promise<ServerHandle> {
  const dataDir = path.join(dir, "data");
  const agentDir = path.join(dir, "agent");
  const workspaceDir = path.join(dir, "workspace");
  await mkdir(dataDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  const socketPath = path.join(dir, "pi-core.sock");
  const server = await startPiCoreServer({
    socketPath,
    dataDir,
    agentDir,
    initialWorkspacePaths: [workspaceDir],
    env: {
      ...process.env,
      PI_APP_USER_DATA_DIR: dataDir,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });
  const client = await connect(socketPath);
  await client.hello();
  const state = await client.request("getState");
  assert.ok(typeof state === "object" && state !== null);
  const workspaceId = (state as { readonly workspaces: readonly { readonly id: string }[] })
    .workspaces[0]?.id;
  assert.ok(workspaceId, "initial workspace is missing");
  return { server, client, workspaceId, socketPath, agentDir };
}

async function waitFor<T>(
  description: string,
  predicate: () => T | undefined | false,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function expectRpcError(
  promise: Promise<unknown>,
  pattern: RegExp,
  code?: number,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof JsonRpcClientError, String(error));
    assert.match(error.message, pattern);
    if (code !== undefined) assert.equal(error.code, code);
    return true;
  });
}

function sessionOf(panel: TerminalPanelSnapshot, terminalId: string) {
  const session = panel.sessions.find((entry) => entry.id === terminalId);
  assert.ok(session, `terminal ${terminalId} missing from snapshot`);
  return session;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function collectTerminalOutput(client: PiCoreClient) {
  const byTerminal = new Map<string, string>();
  const dataEvents: { readonly terminalId: string; readonly data: string }[] = [];
  const exits: { readonly terminalId: string; readonly exitCode?: number }[] = [];
  const errors: { readonly terminalId: string; readonly message: string }[] = [];
  const offData = client.onTerminalData((event) => {
    dataEvents.push(event);
    byTerminal.set(event.terminalId, (byTerminal.get(event.terminalId) ?? "") + event.data);
  });
  const offExit = client.onTerminalExit((event) => exits.push(event));
  const offError = client.onTerminalError((event) => errors.push(event));
  return {
    byTerminal,
    dataEvents,
    exits,
    errors,
    output(terminalId: string): string {
      return byTerminal.get(terminalId) ?? "";
    },
    dispose(): void {
      offData();
      offExit();
      offError();
    },
  };
}

await test("terminal sessions run commands, resize, keep replay, and set titles", async () => {
  await withTempDir(async (dir) => {
    const { server, client, workspaceId } = await launchServer(dir);
    const collected = collectTerminalOutput(client);
    try {
      const scope = "scope-basic";
      const panel = await client.ensureTerminalPanel(workspaceId, scope, { cols: 100, rows: 30 });
      const terminalId = panel.activeSessionId;
      assert.ok(terminalId);
      assert.equal(panel.sessions.length, 1);
      const initial = sessionOf(panel, terminalId);
      assert.equal(initial.status, "running");
      assert.equal(initial.cwd.endsWith(path.join(dir, "workspace")), true);
      assert.equal(initial.shell.length > 0, true);

      await client.writeTerminal(terminalId, "printf 'PI_TERMINAL_%s\\n' BASIC_OK\r");
      await waitFor("basic terminal output", () =>
        collected.output(terminalId).includes("PI_TERMINAL_BASIC_OK"),
      );

      await client.resizeTerminal(terminalId, { cols: 132, rows: 43 });
      await client.writeTerminal(terminalId, "stty size\r");
      await waitFor("terminal resize output", () =>
        /43 132\r?\n/.test(collected.output(terminalId)),
      );

      await client.setTerminalTitle(terminalId, "Build shell");
      const titled = sessionOf(await client.ensureTerminalPanel(workspaceId, scope), terminalId);
      assert.equal(titled.title, "Build shell");
      assert.match(titled.replay, /PI_TERMINAL_BASIC_OK/);
      assert.equal(titled.truncated, false);
      assert.ok(titled.replay.length <= TERMINAL_REPLAY_BUFFER_LENGTH);

      await client.setTitle(terminalId, "   ");
      const resetTitle = sessionOf(
        await client.ensureTerminalPanel(workspaceId, scope),
        terminalId,
      );
      assert.match(resetTitle.title, /^Terminal /);

      const again = await client.ensurePanel(workspaceId, scope);
      assert.equal(again.activeSessionId, terminalId);
      assert.equal(again.sessions.length, 1);
    } finally {
      collected.dispose();
      await client.close();
      await server.close();
    }
  });
});

await test("terminal limits reject oversized writes and sessions beyond eight", async () => {
  await withTempDir(async (dir) => {
    const { server, client, workspaceId } = await launchServer(dir);
    try {
      const scope = "scope-limits";
      const first = await client.ensureTerminalPanel(workspaceId, scope);
      const terminalId = first.activeSessionId;
      assert.ok(terminalId);

      await expectRpcError(
        client.writeTerminal(terminalId, "x".repeat(128 * 1024 + 1)),
        /exceeds|128/,
        -32602,
      );
      assert.deepEqual(await client.ping(), { pong: true });

      const ids = [terminalId];
      for (let index = 1; index < 8; index += 1) {
        const panel = await client.createTerminalSession(workspaceId, scope);
        assert.equal(panel.sessions.length, index + 1);
        ids.push(panel.activeSessionId);
      }
      await expectRpcError(client.createTerminalSession(workspaceId, scope), /up to 8/, -32000);

      const active = await client.setActiveTerminalSession(workspaceId, scope, ids[0]!);
      assert.equal(active.activeSessionId, ids[0]);

      const remainingIds = [...ids];
      while (remainingIds.length > 0) {
        const closingId = remainingIds.shift()!;
        const remaining = await client.closeTerminalSession(closingId);
        if (remainingIds.length === 0) {
          assert.equal(remaining, null);
        } else {
          assert.ok(remaining);
          assert.equal(remaining.sessions.length, remainingIds.length);
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

await test("terminal restart keeps the session id and clears replay", async () => {
  await withTempDir(async (dir) => {
    const { server, client, workspaceId } = await launchServer(dir);
    const collected = collectTerminalOutput(client);
    try {
      const scope = "scope-restart";
      const panel = await client.ensureTerminalPanel(workspaceId, scope, { cols: 90, rows: 25 });
      const terminalId = panel.activeSessionId;
      assert.ok(terminalId);
      await client.writeTerminal(terminalId, "printf 'PI_TERMINAL_%s\\n' BEFORE_RESTART\r");
      await waitFor("pre-restart output", () =>
        collected.output(terminalId).includes("PI_TERMINAL_BEFORE_RESTART"),
      );

      const restarted = await client.restartTerminalSession(terminalId, { cols: 111, rows: 33 });
      assert.equal(restarted.activeSessionId, terminalId);
      const session = sessionOf(restarted, terminalId);
      assert.equal(session.status, "running");
      assert.equal(session.replay, "");
      assert.equal(session.truncated, false);

      await client.writeTerminal(terminalId, "stty size\r");
      await waitFor("post-restart resize", () => /33 111\r?\n/.test(collected.output(terminalId)));
    } finally {
      collected.dispose();
      await client.close();
      await server.close();
    }
  });
});

await test("closing, restarting, disconnecting, and shutdown kill PTY children", async () => {
  await withTempDir(async (dir) => {
    const { server, client, workspaceId, socketPath } = await launchServer(dir);
    const collected = collectTerminalOutput(client);
    try {
      const scope = "scope-orphans";
      const panel = await client.ensureTerminalPanel(workspaceId, scope);
      const firstId = panel.activeSessionId;
      assert.ok(firstId);

      const spawnSleep = async (terminalId: string): Promise<number> => {
        const before = collected.output(terminalId).length;
        await client.writeTerminal(terminalId, "sleep 60 & echo PI_TERMINAL_CHILD:$!\r");
        const match = await waitFor("background child pid", () => {
          const output = collected.output(terminalId).slice(before);
          const found = output.match(/PI_TERMINAL_CHILD:(\d+)/);
          return found ? Number(found[1]) : undefined;
        });
        assert.equal(processAlive(match), true);
        return match;
      };

      const closePid = await spawnSleep(firstId);
      await client.closeTerminalSession(firstId);
      await waitFor("closed terminal child exit", () => !processAlive(closePid), 5_000);

      const restartPanel = await client.createTerminalSession(workspaceId, scope);
      const restartId = restartPanel.activeSessionId;
      assert.ok(restartId);
      const restartPid = await spawnSleep(restartId);
      await client.restartTerminalSession(restartId);
      await waitFor("restarted terminal child exit", () => !processAlive(restartPid), 5_000);

      const secondClient = await connect(socketPath);
      try {
        await secondClient.hello();
        const secondPanel = await secondClient.ensureTerminalPanel(workspaceId, scope);
        const secondId = secondPanel.activeSessionId;
        assert.ok(secondId);
        const secondCollected = collectTerminalOutput(secondClient);
        try {
          const before = secondCollected.output(secondId).length;
          await secondClient.writeTerminal(secondId, "sleep 60 & echo PI_TERMINAL_CHILD:$!\r");
          const pid = await waitFor("second client child pid", () => {
            const found = secondCollected
              .output(secondId)
              .slice(before)
              .match(/PI_TERMINAL_CHILD:(\d+)/);
            return found ? Number(found[1]) : undefined;
          });
          assert.equal(processAlive(pid), true);
          await secondClient.close();
          await waitFor("disconnected client child exit", () => !processAlive(pid), 5_000);
        } finally {
          secondCollected.dispose();
        }
      } finally {
        await secondClient.close();
      }

      const exitPanel = await client.createTerminalSession(workspaceId, scope);
      const exitId = exitPanel.activeSessionId;
      assert.ok(exitId);
      const naturalExitPid = await spawnSleep(exitId);
      await client.writeTerminal(exitId, "exit\r");
      await waitFor("natural terminal exit event", () =>
        collected.exits.some((event) => event.terminalId === exitId),
      );
      await waitFor(
        "naturally exited terminal child exit",
        () => !processAlive(naturalExitPid),
        5_000,
      );

      const shutdownPid = await spawnSleep(restartId);
      await client.close();
      collected.dispose();
      await server.close();
      await waitFor("server shutdown child exit", () => !processAlive(shutdownPid), 5_000);
      return;
    } finally {
      collected.dispose();
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});

await test("terminal bursts keep replay capped and the server responsive", async () => {
  await withTempDir(async (dir) => {
    const { server, client, workspaceId } = await launchServer(dir);
    const collected = collectTerminalOutput(client);
    try {
      const scope = "scope-stress";
      const panel = await client.ensureTerminalPanel(workspaceId, scope);
      const terminalId = panel.activeSessionId;
      assert.ok(terminalId);

      await client.writeTerminal(
        terminalId,
        "seq 1 200000; printf 'PI_TERMINAL_%s\\n' STRESS_DONE\r",
      );
      const ping = await client.ping();
      assert.deepEqual(ping, { pong: true });
      await waitFor(
        "stress test completion marker",
        () => collected.output(terminalId).includes("PI_TERMINAL_STRESS_DONE"),
        30_000,
      );
      await delay(20);

      const snapshot = sessionOf(await client.ensureTerminalPanel(workspaceId, scope), terminalId);
      assert.equal(snapshot.truncated, true);
      assert.ok(snapshot.replay.length <= TERMINAL_REPLAY_BUFFER_LENGTH);
      assert.match(snapshot.replay, /PI_TERMINAL_STRESS_DONE/);
      assert.ok(
        collected.dataEvents.length < 10_000,
        `expected coalesced terminal events, got ${collected.dataEvents.length}`,
      );
      assert.deepEqual(await client.ping(), { pong: true });
    } finally {
      collected.dispose();
      await client.close();
      await server.close();
    }
  });
});

await test("slow terminal clients apply backpressure without losing output", async () => {
  await withTempDir(async (dir) => {
    const { server, client, workspaceId, socketPath } = await launchServer(dir);
    const raw = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      raw.once("connect", () => resolve());
      raw.once("error", reject);
    });
    const incoming: Record<string, unknown>[] = [];
    let rawBuffer = "";
    raw.on("data", (chunk: Buffer) => {
      rawBuffer += chunk.toString("utf8");
      for (;;) {
        const newline = rawBuffer.indexOf("\n");
        if (newline === -1) break;
        const line = rawBuffer.slice(0, newline);
        rawBuffer = rawBuffer.slice(newline + 1);
        if (!line.trim()) continue;
        incoming.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    let rawOutput = "";
    const consumeNotifications = (message: Record<string, unknown>): void => {
      if (message.method === "pi-gui:terminal-data") {
        const params = message.params as { readonly terminalId: string; readonly data: string };
        rawOutput += params.data;
      }
    };
    const rawRequest = async (
      id: number,
      method: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      raw.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      for (;;) {
        const message = await waitFor(`raw response ${id}`, () => incoming.shift(), 20_000);
        if (message.id === id) {
          if (message.error) throw new Error(JSON.stringify(message.error));
          return message.result;
        }
        consumeNotifications(message);
      }
    };
    try {
      const panel = (await rawRequest(1, "pi-gui:terminal-ensure-panel", {
        workspaceId,
        terminalScopeId: "scope-backpressure",
      })) as TerminalPanelSnapshot;
      const terminalId = panel.activeSessionId;
      assert.ok(terminalId);
      await rawRequest(2, "pi-gui:terminal-write", {
        terminalId,
        data: "seq 1 300000; printf 'PI_TERMINAL_%s\\n' BACKPRESSURE_DONE\r",
      });
      raw.pause();
      await delay(300);
      assert.deepEqual(await client.ping(), { pong: true });
      raw.resume();
      while (incoming.length > 0) {
        consumeNotifications(incoming.shift()!);
      }
      const deadline = Date.now() + 25_000;
      while (!rawOutput.includes("PI_TERMINAL_BACKPRESSURE_DONE")) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for backpressured output (${rawOutput.length} chars)`);
        }
        const message = incoming.shift();
        if (message) consumeNotifications(message);
        else await delay(10);
      }
      const refreshed = (await rawRequest(3, "pi-gui:terminal-ensure-panel", {
        workspaceId,
        terminalScopeId: "scope-backpressure",
      })) as TerminalPanelSnapshot;
      const snapshot = sessionOf(refreshed, terminalId);
      assert.equal(snapshot.truncated, true);
      assert.ok(snapshot.replay.length <= TERMINAL_REPLAY_BUFFER_LENGTH);
      assert.match(snapshot.replay, /PI_TERMINAL_BACKPRESSURE_DONE/);
    } finally {
      raw.destroy();
      await client.close();
      await server.close();
    }
  });
});
