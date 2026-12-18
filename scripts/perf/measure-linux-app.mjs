#!/usr/bin/env node
/**
 * Linux performance harness for the packaged Tauri pi-gui app.
 *
 *   node scripts/perf/measure-linux-app.mjs --scenario idle --runs 5
 *
 * Runtime scenarios launch the packaged binary on X11 (or under xvfb-run when
 * DISPLAY is unset) with isolated PI_CORE_SOCKET, PI_CORE_DATA_DIR,
 * PI_APP_USER_DATA_DIR and workspace directories, then talk to the real
 * bundled pi-core over JSON-RPC.
 *
 * Stdout is one JSON document. Progress goes to stderr.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  clkTck,
  listPids,
  median,
  parseProcStat,
  processStartWallMs,
  readProcessTree,
  readUptimeSeconds,
  startTreeSampler,
} from "./proc-metrics.mjs";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..");
const linuxDir = path.join(repoRoot, "apps", "linux");
const defaultBin = path.join(linuxDir, "release", "linux-unpacked", "pi-gui");

const SCENARIOS = ["smoke", "idle", "streaming", "terminal", "bundle", "package"];
const PROVIDER_ENV = [
  "ANTHROPIC_OAUTH_TOKEN",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_GATEWAY_ID",
];

const IDLE_SAMPLE_MS = 2000;
const IDLE_PSS_MS = 10_000;
const WORK_SAMPLE_MS = 500;
const WORK_PSS_MS = 1000;

const SEED_MESSAGES = 120;
const SEED_BODY_CHARS = 2400;
const STREAM_DELTAS = 150;

function parseArgs(argv) {
  const opts = {
    scenario: "smoke",
    bin: defaultBin,
    runs: null,
    settleSeconds: 30,
    idleSeconds: 60,
    out: null,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      index += 1;
      return value;
    };
    switch (arg) {
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--scenario":
        opts.scenario = take();
        break;
      case "--bin":
        opts.bin = path.resolve(process.cwd(), take());
        break;
      case "--runs":
        opts.runs = Number(take());
        break;
      case "--settle-seconds":
        opts.settleSeconds = Number(take());
        break;
      case "--idle-seconds":
        opts.idleSeconds = Number(take());
        break;
      case "--out":
        opts.out = take();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!SCENARIOS.includes(opts.scenario)) {
    throw new Error(`Unknown scenario ${opts.scenario}. Expected ${SCENARIOS.join(", ")}`);
  }
  if (opts.runs !== null && (!Number.isInteger(opts.runs) || opts.runs < 1)) {
    throw new Error("--runs must be a positive integer");
  }
  for (const [name, value] of [
    ["settle-seconds", opts.settleSeconds],
    ["idle-seconds", opts.idleSeconds],
  ]) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid --${name}`);
  }
  return opts;
}

function helpText() {
  return `Usage: node scripts/perf/measure-linux-app.mjs --scenario <name> [options]

Scenarios:
  smoke       Packaged app smoke: window, workspace, session, PTY, extension view, clean shutdown.
  idle        Settled app. Default 30s settle + 60s window. PSS, CPU, startup.
  streaming   120 seeded messages of 2400 chars + 150 streamed deltas via a local mock provider.
  terminal    Integrated PTY running \`seq 1 2000000\`.
  bundle      gzip -9 size of the Linux renderer assets (entry JS, total JS, CSS).
  package     du -b AppImage/deb and du -sb linux-unpacked.

Options:
  --bin <path>             Packaged pi-gui binary (default apps/linux/release/linux-unpacked/pi-gui).
  --runs N                 Runtime scenarios default to 5; smoke/bundle/package default to 1.
  --settle-seconds N       Idle settle before the window (default 30).
  --idle-seconds N         Idle measurement window (default 60).
  --out file.json          Also write the JSON document to this path.

Stdout is the JSON report. Progress goes to stderr.
`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(value, digits) {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function machineInfo(opts) {
  const cpuinfo = existsSync("/proc/cpuinfo") ? readFileSync("/proc/cpuinfo", "utf8") : "";
  const meminfo = existsSync("/proc/meminfo") ? readFileSync("/proc/meminfo", "utf8") : "";
  const osRelease = existsSync("/etc/os-release") ? readFileSync("/etc/os-release", "utf8") : "";
  const memKiB = Number(/^MemTotal:\s+(\d+)/m.exec(meminfo)?.[1] ?? NaN);
  return {
    os: osRelease.match(/^PRETTY_NAME="(.*)"$/m)?.[1] ?? null,
    kernel: execFileSync("uname", ["-r"], { encoding: "utf8" }).trim(),
    cpu: cpuinfo.match(/^model name\s*:\s*(.+)$/m)?.[1]?.trim() ?? null,
    cpus: os.availableParallelism?.() ?? os.cpus().length,
    memTotalKiB: Number.isFinite(memKiB) ? memKiB : null,
    harnessNode: process.version,
    display: process.env.DISPLAY ?? null,
    xvfb: !process.env.DISPLAY,
    dri: existsSync("/dev/dri"),
    bin: opts.bin,
  };
}

/* ── /proc helpers ───────────────────────────────────────── */

function readProcEnviron(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    const map = new Map();
    for (const entry of raw.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      map.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
    return map;
  } catch {
    return null;
  }
}

function readProcCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function readProcComm(pid) {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.comm ?? null;
  } catch {
    return null;
  }
}

function readProcPgrp(pid) {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.pgrp ?? null;
  } catch {
    return null;
  }
}

function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return Boolean(stat) && stat.state !== "Z" && stat.state !== "X";
  } catch {
    return false;
  }
}

function procStartWallMs(pid) {
  const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (!stat) throw new Error(`Could not parse /proc/${pid}/stat`);
  return processStartWallMs({
    starttimeTicks: stat.starttime,
    hz: clkTck(),
    uptimeSeconds: readUptimeSeconds(),
    nowMs: Date.now(),
  });
}

function findOrphans(socketPath) {
  const orphans = [];
  for (const pid of listPids()) {
    if (pid === process.pid) continue;
    const environ = readProcEnviron(pid);
    const cmdline = readProcCmdline(pid);
    const envMatch = environ?.get("PI_CORE_SOCKET") === socketPath;
    const cmdMatch = cmdline.some((arg) => arg === socketPath || arg.includes(socketPath));
    if (!envMatch && !cmdMatch) continue;
    const comm = readProcComm(pid) ?? "";
    if (comm === "Xvfb" || comm.startsWith("Xvfb")) continue;
    if (comm === "xauth" || comm === "mcookie") continue;
    if (
      comm === "xvfb-run" ||
      cmdline.some((arg) => arg === "xvfb-run" || arg.endsWith("/xvfb-run"))
    ) {
      continue;
    }
    let exe = null;
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {
      // Exited or inaccessible.
    }
    orphans.push({
      pid,
      comm,
      exe,
      cmd: cmdline.slice(0, 5).join(" "),
    });
  }
  return orphans;
}

/* ── JSON-RPC socket client ──────────────────────────────── */

class RpcClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    this.buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => this.handleData(chunk));
    socket.on("error", (error) => this.failPending(error));
    socket.on("close", () => {
      this.closed = true;
      this.failPending(new Error("pi-core connection closed"));
    });
  }

  static connect(socketPath, timeoutMs = 1000) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`Timed out connecting to ${socketPath}`));
      }, timeoutMs);
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      socket.once("error", fail);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off("error", fail);
        resolve(new RpcClient(socket));
      });
    });
  }

  onNotification(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  request(method, params, timeoutMs = 30_000) {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new Error("pi-core connection closed"));
    }
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    const frame = `${JSON.stringify(message)}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi-core ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.write(frame);
    });
  }

  handleData(chunk) {
    this.buffer += chunk;
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || parsed.jsonrpc !== "2.0") continue;
      if (parsed.id !== undefined && parsed.id !== null) {
        const pending = this.pending.get(Number(parsed.id));
        if (!pending) continue;
        this.pending.delete(Number(parsed.id));
        if (parsed.error) {
          const error = new Error(
            `JSON-RPC ${parsed.error.code ?? "error"}: ${parsed.error.message ?? "unknown error"}`,
          );
          error.code = parsed.error.code;
          error.data = parsed.error.data;
          pending.reject(error);
        } else {
          pending.resolve(parsed.result);
        }
        continue;
      }
      if (typeof parsed.method !== "string") continue;
      for (const listener of [...this.listeners]) {
        try {
          listener(parsed.method, parsed.params);
        } catch {
          // A faulty listener must not break the read loop.
        }
      }
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.failPending(new Error("pi-core client closed"));
    this.socket.destroy();
  }
}

async function tryReadyRpc(socketPath) {
  let client;
  try {
    client = await RpcClient.connect(socketPath, 500);
    const hello = await client.request("hello", { protocolVersion: 1 }, 1000);
    const ping = await client.request("ping", undefined, 1000);
    if (hello?.protocolVersion !== 1 || ping?.pong !== true) {
      client.close();
      return null;
    }
    return client;
  } catch {
    client?.close();
    return null;
  }
}

/* ── Isolated launch and X11 readiness ───────────────────── */

async function prepareIsolatedDirs() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-linux-perf-"));
  const dataDir = path.join(root, "data");
  const userDataDir = path.join(root, "user-data");
  const agentDir = path.join(root, "agent");
  const workspacePath = path.join(root, "workspace");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(userDataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(workspacePath, { recursive: true }),
  ]);
  await writeFile(path.join(agentDir, "auth.json"), "{}\n");
  await writeFile(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify(
      {
        defaultThinkingLevel: "off",
        enabledModels: [],
        cacheWarming: "off",
        extensions: [],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    `${JSON.stringify({ providers: {} }, null, 2)}\n`,
  );
  return {
    root,
    dataDir,
    userDataDir,
    agentDir,
    workspacePath,
    socketPath: path.join(root, "pi-core.sock"),
  };
}

async function removeIsolatedDir(dir) {
  const root = realpathSync(os.tmpdir());
  const target = realpathSync(dir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Refusing to delete ${target}`);
  }
  await rm(target, { recursive: true, force: true });
}

function buildAppEnv(dirs) {
  const env = { ...process.env };
  delete env.PI_CORE_ENTRY;
  delete env.PI_CORE_NODE_BIN;
  delete env.PI_APP_TEST_MODE;
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(env)) {
    if (key.endsWith("_API_KEY") || PROVIDER_ENV.includes(key)) delete env[key];
  }
  env.PI_CORE_SOCKET = dirs.socketPath;
  env.PI_CORE_DATA_DIR = dirs.dataDir;
  env.PI_APP_USER_DATA_DIR = dirs.userDataDir;
  env.PI_CODING_AGENT_DIR = dirs.agentDir;
  env.PI_GUI_DISABLE_UPDATE_CHECK = "1";
  // The harness always measures the X11 surface, even on Wayland hosts.
  env.GDK_BACKEND = "x11";
  delete env.WAYLAND_DISPLAY;
  return env;
}

function findAppProcess(rootPid, binPath) {
  const tree = readProcessTree(rootPid, false);
  if (!tree) return null;
  const realBin = realpathSync(binPath);
  const base = path.basename(binPath);
  for (const process of tree) {
    if (process.pid === rootPid) continue;
    let exe = null;
    try {
      exe = realpathSync(readlinkSync(`/proc/${process.pid}/exe`));
    } catch {
      // May exit during scan.
    }
    if (exe && exe === realBin) return process.pid;
    const cmd = readProcCmdline(process.pid);
    if (cmd[0] === binPath || cmd[0] === realBin) return process.pid;
    if (process.comm === base.slice(0, 15)) return process.pid;
  }
  return null;
}

async function inspectMappedX11Window(id, env) {
  try {
    const { stdout } = await execFileAsync("xwininfo", ["-id", id], {
      env,
      timeout: 1500,
      encoding: "utf8",
    });
    const mapState = /Map State:\s*(\S+)/.exec(stdout)?.[1] ?? "";
    const width = Number(/Width:\s+(\d+)/.exec(stdout)?.[1] ?? NaN);
    const height = Number(/Height:\s+(\d+)/.exec(stdout)?.[1] ?? NaN);
    if (mapState !== "IsViewable") return null;
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
    if (width < 64 || height < 64) return null;
    return { id, width, height, mapState };
  } catch {
    return null;
  }
}

async function isWindowMapped(pid, appEnvironment) {
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...(appEnvironment.display ? { DISPLAY: appEnvironment.display } : {}),
    ...(appEnvironment.xauthority ? { XAUTHORITY: appEnvironment.xauthority } : {}),
  };
  for (const args of [
    ["search", "--onlyvisible", "--pid", String(pid)],
    ["search", "--pid", String(pid)],
  ]) {
    try {
      const { stdout } = await execFileAsync("xdotool", args, {
        env,
        timeout: 1500,
        encoding: "utf8",
      });
      const ids = stdout
        .trim()
        .split(/\s+/)
        .filter((value) => /^\d+$/.test(value));
      for (const id of ids) {
        const hexId = `0x${Number(id).toString(16)}`;
        const info = await inspectMappedX11Window(hexId, env);
        if (info) {
          return {
            mapped: true,
            detection: "xdotool",
            windowId: info.id,
            width: info.width,
            height: info.height,
          };
        }
      }
    } catch {
      // Try the next xdotool mode, then xwininfo.
    }
  }
  try {
    const { stdout } = await execFileAsync("xwininfo", ["-root", "-tree"], {
      env,
      timeout: 1500,
      encoding: "utf8",
    });
    const title = readTauriWindowTitle();
    const candidates = [];
    for (const line of stdout.split("\n")) {
      const match = /(0x[0-9a-f]+)\s+"([^"]*)"/i.exec(line);
      if (!match) continue;
      const [, id, name] = match;
      if (title && name === title) candidates.push({ id, priority: 0 });
      else if (/Pi \(Linux\)|pi-gui/i.test(name)) candidates.push({ id, priority: 1 });
    }
    candidates.sort((a, b) => a.priority - b.priority);
    for (const candidate of candidates) {
      const info = await inspectMappedX11Window(candidate.id, env);
      if (info) {
        return {
          mapped: true,
          detection: "xwininfo",
          windowId: info.id,
          width: info.width,
          height: info.height,
        };
      }
    }
  } catch {
    // Not mapped yet.
  }
  return { mapped: false, detection: null, windowId: null };
}

function readTauriWindowTitle() {
  try {
    const config = JSON.parse(
      readFileSync(path.join(linuxDir, "src-tauri", "tauri.conf.json"), "utf8"),
    );
    return config?.app?.windows?.[0]?.title ?? null;
  } catch {
    return null;
  }
}

function waitForChildExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

async function launchPackagedApp(opts, dirs) {
  const binPath = opts.bin;
  if (!existsSync(binPath)) {
    throw new Error(`Packaged binary does not exist: ${binPath}`);
  }
  const env = buildAppEnv(dirs);
  const useXvfb = !env.DISPLAY;
  const command = useXvfb ? "xvfb-run" : binPath;
  const args = useXvfb ? ["-a", "--server-args=-screen 0 1280x900x24", binPath] : [];
  const stderrTail = [];
  const child = spawn(command, args, {
    cwd: dirs.workspacePath,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exitInfo = null;
  let spawnError = null;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
  });
  const keep = (chunk) => {
    for (const line of chunk.toString().split("\n")) {
      if (!line) continue;
      stderrTail.push(line);
    }
    if (stderrTail.length > 80) stderrTail.splice(0, stderrTail.length - 80);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);

  const launched = {
    child,
    rootPid: child.pid,
    pgrp: readProcPgrp(child.pid) ?? child.pid,
    appPid: null,
    binPath,
    dirs,
    socketPath: dirs.socketPath,
    useXvfb,
    rpc: null,
    startupMs: null,
    window: null,
    stderrTail,
    get exitInfo() {
      return exitInfo;
    },
  };

  try {
    if (!child.pid) throw new Error(`Failed to spawn ${command}: ${spawnError?.message}`);
    if (!useXvfb) {
      launched.appPid = child.pid;
    } else {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !launched.appPid) {
        if (exitInfo || spawnError) {
          throw new Error(
            `xvfb-run exited before launching the app (${JSON.stringify(exitInfo ?? spawnError?.message)})`,
          );
        }
        launched.appPid = findAppProcess(child.pid, binPath);
        if (!launched.appPid) await delay(20);
      }
      if (!launched.appPid) throw new Error("Could not locate the app pid under xvfb-run");
    }
    const startWallMs = procStartWallMs(launched.appPid);
    const appEnvironment = readAppX11Environment(launched.appPid, env);
    const deadline = Date.now() + 15_000;
    let socketReady = false;
    let windowState = { mapped: false, detection: null, windowId: null };
    while (Date.now() < deadline) {
      if (exitInfo) {
        throw new Error(
          `App exited during startup (code=${exitInfo.code ?? "null"} signal=${exitInfo.signal ?? "null"})`,
        );
      }
      if (!launched.rpc) {
        launched.rpc = await tryReadyRpc(dirs.socketPath);
        if (launched.rpc) socketReady = true;
      }
      if (!windowState.mapped) {
        windowState = await isWindowMapped(launched.appPid, appEnvironment);
      }
      if (socketReady && windowState.mapped) {
        launched.startupMs = Date.now() - startWallMs;
        launched.window = windowState;
        return launched;
      }
      await delay(100);
    }
    throw new Error(
      `Timed out after 15s waiting for ${socketReady ? "the X11 window" : "pi-core"} (socketReady=${socketReady}, windowMapped=${windowState.mapped})`,
    );
  } catch (error) {
    await shutdownApp(launched).catch(() => undefined);
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    wrapped.stderrTail = stderrTail.slice();
    throw wrapped;
  }
}

function readAppX11Environment(appPid, fallbackEnv) {
  const environ = readProcEnviron(appPid);
  return {
    display: environ?.get("DISPLAY") ?? fallbackEnv.DISPLAY ?? null,
    xauthority: environ?.get("XAUTHORITY") ?? fallbackEnv.XAUTHORITY ?? null,
  };
}

function signalPid(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function signalProcessGroup(pgrp, signal) {
  if (!Number.isInteger(pgrp) || pgrp <= 0) return false;
  const harnessPgrp = readProcPgrp(process.pid);
  if (pgrp === harnessPgrp) return false;
  try {
    process.kill(-pgrp, signal);
    return true;
  } catch {
    return false;
  }
}

function shutdownState(launched) {
  const orphans = findOrphans(launched.socketPath);
  return {
    rootAlive: isPidRunning(launched.rootPid),
    appAlive: isPidRunning(launched.appPid),
    orphans,
  };
}

function shutdownClean(state) {
  return !state.appAlive && !state.rootAlive && state.orphans.length === 0;
}

async function waitForShutdown(launched, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  let state = shutdownState(launched);
  while (!shutdownClean(state) && Date.now() < deadline) {
    await delay(50);
    state = shutdownState(launched);
  }
  return state;
}

async function shutdownApp(launched) {
  if (!launched?.appPid && !launched?.rootPid) {
    return { orphanProcesses: 0, cleanShutdown: true, forcedKill: false };
  }
  if (!launched.rootPid) {
    return {
      orphanProcesses: findOrphans(launched.socketPath).length,
      cleanShutdown: false,
      forcedKill: false,
    };
  }
  const rpc = launched.rpc;
  launched.rpc = null;
  rpc?.close();

  let state = shutdownState(launched);
  if (shutdownClean(state)) {
    await Promise.race([waitForChildExit(launched.child), delay(500)]).catch(() => undefined);
    return {
      orphanProcesses: 0,
      cleanShutdown: true,
      forcedKill: false,
      usedProcessGroupFallback: false,
      ...(launched.exitInfo ?? {}),
    };
  }

  signalPid(launched.appPid, "SIGTERM");
  state = await waitForShutdown(launched, 750);
  let usedProcessGroupFallback = false;
  if (!shutdownClean(state)) {
    usedProcessGroupFallback = signalProcessGroup(launched.pgrp, "SIGTERM");
    state = await waitForShutdown(launched, 5000 - 750);
  }

  let forcedKill = false;
  if (!shutdownClean(state)) {
    forcedKill = true;
    signalPid(launched.appPid, "SIGKILL");
    signalPid(launched.rootPid, "SIGKILL");
    signalProcessGroup(launched.pgrp, "SIGKILL");
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      state = shutdownState(launched);
      if (shutdownClean(state)) break;
      for (const orphan of state.orphans) signalPid(orphan.pid, "SIGKILL");
      await delay(50);
    }
    state = shutdownState(launched);
  }

  if (state.orphans.length > 0) {
    throw new Error(
      `Leftover processes after shutdown: ${state.orphans
        .map((orphan) => `${orphan.pid}:${orphan.comm}`)
        .join(", ")}`,
    );
  }
  // Wait briefly for the detached wrapper to exit so its temp files clear.
  const exitPromise = waitForChildExit(launched.child);
  await Promise.race([exitPromise, delay(500)]);
  return {
    orphanProcesses: state.orphans.length,
    cleanShutdown: !forcedKill,
    forcedKill,
    usedProcessGroupFallback,
    ...(launched.exitInfo ?? {}),
  };
}

async function withPackagedApp(opts, prepare, run) {
  const dirs = await prepareIsolatedDirs();
  let launched;
  try {
    if (prepare) await prepare(dirs);
    launched = await launchPackagedApp(opts, dirs);
    const startupMs = launched.startupMs;
    const result = await run(launched, dirs);
    const shutdown = await shutdownApp(launched);
    launched = null;
    const cleanShutdown = shutdown.cleanShutdown && shutdown.orphanProcesses === 0;
    const finalResult = {
      ...result,
      startupMs: round(result.startupMs ?? startupMs ?? 0, 1),
      orphanProcesses: shutdown.orphanProcesses,
      cleanShutdown,
      shutdown,
    };
    if (typeof result.windowOpened === "boolean") {
      finalResult.ok =
        result.windowOpened &&
        result.workspaceLoaded &&
        result.sessionRan &&
        result.terminalPtyWorked &&
        result.extensionViewWorked &&
        cleanShutdown;
    }
    return finalResult;
  } catch (error) {
    if (launched) await shutdownApp(launched).catch(() => undefined);
    const wrapped = error instanceof Error ? error : new Error(String(error));
    if (!wrapped.stderrTail && launched?.stderrTail)
      wrapped.stderrTail = launched.stderrTail.slice();
    throw wrapped;
  } finally {
    await removeIsolatedDir(dirs.root).catch(() => undefined);
  }
}

/* ── Scenarios ───────────────────────────────────────────── */

function extensionRuntimeEntries(binPath) {
  const unpacked = path.dirname(existsSync(binPath) ? realpathSync(binPath) : binPath);
  const packagedNodeModules = path.join(unpacked, "resources", "pi-core", "node_modules");
  const candidates = (relative) => [
    path.join(packagedNodeModules, ...relative),
    path.join(repoRoot, ...relative),
  ];
  const extensionUi = candidates(["@pi-gui", "extension-ui", "dist", "index.js"]).find(existsSync);
  const chord = candidates(["@earendil-works", "chord", "dist", "index.js"]).find(existsSync);
  if (!extensionUi || !chord) {
    throw new Error(
      "Could not locate @pi-gui/extension-ui and @earendil-works/chord for the smoke extension",
    );
  }
  return { extensionUi, chord };
}

async function prepareSmokeExtension(dirs, binPath) {
  const { extensionUi, chord } = extensionRuntimeEntries(binPath);
  const extensionDir = path.join(dirs.root, "smoke-extension");
  await mkdir(path.join(extensionDir, "dist"), { recursive: true });
  await writeFile(
    path.join(extensionDir, "package.json"),
    `${JSON.stringify({ name: "pi-gui-smoke-extension", private: true, type: "module" }, null, 2)}\n`,
  );
  const entry = path.join(extensionDir, "index.ts");
  await writeFile(
    path.join(extensionDir, "dist", "desktop.js"),
    "export function mount() { return () => {}; }\n",
  );
  await writeFile(
    entry,
    `import { defineFacet } from ${JSON.stringify(pathToFileURL(chord).href)};
import { registerDesktopView } from ${JSON.stringify(pathToFileURL(extensionUi).href)};

export default function smokeExtension(pi) {
  registerDesktopView(pi, {
    id: "smoke-view",
    title: "Smoke View",
    source: import.meta.url,
    frontend: new URL("./dist/desktop.js", import.meta.url),
    backend: () => defineFacet({ id: "pi-gui-smoke-view-backend", setup() {} }),
  });
}
`,
  );
  await writeFile(
    path.join(dirs.agentDir, "settings.json"),
    `${JSON.stringify(
      {
        defaultThinkingLevel: "off",
        enabledModels: [],
        cacheWarming: "off",
        extensions: [entry],
      },
      null,
      2,
    )}\n`,
  );
  return entry;
}

async function scenarioSmoke(opts) {
  return withPackagedApp(
    opts,
    (dirs) => prepareSmokeExtension(dirs, opts.bin),
    async (launched, dirs) => {
      const rpc = launched.rpc;
      const startupMs = launched.startupMs;
      const checks = {
        windowOpened: Boolean(launched.window?.mapped && rpc),
        workspaceLoaded: false,
        sessionRan: false,
        terminalPtyWorked: false,
        extensionViewWorked: false,
        cleanShutdown: false,
      };
      let workspaceId = null;
      let sessionId = null;
      let viewId = null;
      let terminalId = null;

      const state = await rpc.request("pi-gui:add-workspace-path", {
        path: dirs.workspacePath,
      });
      const workspace = state?.workspaces?.find((entry) => entry.path === dirs.workspacePath);
      if (!workspace) throw new Error("Added workspace did not appear in state");
      workspaceId = workspace.id;
      const observedState = await rpc.request("getState");
      if (!observedState?.workspaces?.some((entry) => entry.id === workspaceId)) {
        throw new Error("getState did not include the added workspace");
      }
      checks.workspaceLoaded = true;

      const sessionState = await rpc.request("pi-gui:create-session", {
        workspaceId,
        title: "Linux smoke session",
      });
      sessionId = sessionState?.selectedSessionId;
      if (!sessionId) throw new Error("create-session returned no selectedSessionId");
      const createdWorkspace = sessionState.workspaces?.find((entry) => entry.id === workspaceId);
      if (!createdWorkspace?.sessions?.some((entry) => entry.id === sessionId)) {
        throw new Error("Created session did not appear in workspace state");
      }
      const refreshed = await rpc.request("getState");
      if (refreshed?.selectedSessionId !== sessionId) {
        throw new Error("Created session was not active in state");
      }
      const transcript = await rpc.request("pi-gui:selected-transcript-request", {
        target: { workspaceId, sessionId },
      });
      if (
        !transcript ||
        transcript.workspaceId !== workspaceId ||
        transcript.sessionId !== sessionId ||
        !Array.isArray(transcript.transcript)
      ) {
        throw new Error("Created session transcript was not available");
      }
      checks.sessionRan = true;

      // Terminal PTY smoke check.
      const terminalData = new Map();
      const offTerminal = rpc.onNotification((method, params) => {
        if (method !== "pi-gui:terminal-data" || typeof params?.terminalId !== "string") return;
        terminalData.set(
          params.terminalId,
          (terminalData.get(params.terminalId) ?? "") + String(params.data ?? ""),
        );
      });
      try {
        const panel = await rpc.request("pi-gui:terminal-create-session", {
          workspaceId,
          terminalScopeId: sessionId,
          size: { cols: 80, rows: 24 },
        });
        terminalId = panel?.activeSessionId ?? panel?.sessions?.[0]?.id;
        if (!terminalId) throw new Error("terminal-create-session returned no terminal id");
        await rpc.request("pi-gui:terminal-write", {
          terminalId,
          data: "echo PI_LINUX_SMOKE_PTY_OK\n",
        });
        const deadline = Date.now() + 10_000;
        let output = "";
        while (Date.now() < deadline) {
          output = terminalData.get(terminalId) ?? "";
          if (/(?:^|[\r\n])PI_LINUX_SMOKE_PTY_OK(?:\r?\n|$)/.test(output)) break;
          await delay(50);
        }
        if (!/(?:^|[\r\n])PI_LINUX_SMOKE_PTY_OK(?:\r?\n|$)/.test(output)) {
          throw new Error(
            `Terminal PTY marker was not observed (tail: ${JSON.stringify(output.slice(-200))})`,
          );
        }
        checks.terminalPtyWorked = true;
        await rpc.request("pi-gui:terminal-close-session", { terminalId });
      } finally {
        offTerminal();
      }

      // Extension view smoke check: list, open, document, asset, close.
      const target = { workspaceId, sessionId };
      const deadline = Date.now() + 15_000;
      let view = null;
      let lastError = null;
      while (Date.now() < deadline) {
        const views = await rpc.request("pi-gui:list-extension-views", { target });
        if (Array.isArray(views)) {
          const candidate = views.find((entry) => entry.id === "smoke-view");
          if (candidate?.state === "ready") {
            view = candidate;
            break;
          }
          if (candidate?.state === "error") lastError = candidate.error ?? "extension view error";
        }
        await delay(100);
      }
      if (!view) {
        throw new Error(`Extension view did not become ready${lastError ? `: ${lastError}` : ""}`);
      }
      viewId = view.id;
      const opened = await rpc.request("pi-gui:open-extension-view", {
        target,
        extensionId: view.extensionId,
        viewId: view.id,
      });
      if (!opened?.connectionId || !String(opened.frameUrl ?? "").startsWith("pi-extension://")) {
        throw new Error("open-extension-view did not return a pi-extension:// frame URL");
      }
      const document = await rpc.request("pi-gui:get-extension-view-document", {
        connectionId: opened.connectionId,
      });
      if (!String(document?.content ?? "").includes("<!doctype html>")) {
        throw new Error("get-extension-view-document did not return an HTML document");
      }
      const asset = await rpc.request("pi-gui:get-extension-view-asset", {
        connectionId: opened.connectionId,
        path: "desktop.js",
      });
      if (!String(asset?.content ?? "").includes("mount")) {
        throw new Error("get-extension-view-asset did not return the frontend asset");
      }
      const hostAsset = await rpc.request("pi-gui:get-extension-view-asset", {
        connectionId: opened.connectionId,
        path: "_host/frame-bridge.js",
      });
      if (!hostAsset?.content) {
        throw new Error("get-extension-view-asset did not return the host frame bridge");
      }
      await rpc.request("pi-gui:close-extension-view", { connectionId: opened.connectionId });
      checks.extensionViewWorked = true;

      return {
        ok: Object.values(checks).every(Boolean),
        startupMs,
        ...checks,
        windowDetection: launched.window?.detection ?? null,
        windowId: launched.window?.windowId ?? null,
        workspaceId,
        sessionId,
        viewId,
        terminalId,
      };
    },
  );
}

function publicSample(stats, extra = {}) {
  return {
    wallMs: stats.wallMs,
    pssKiB: stats.pssKiB,
    pssHeadlineKiB: stats.pssKiB,
    pssHeadlineMiB: stats.pssKiB === null ? null : round(stats.pssKiB / 1024, 1),
    pssMaxKiB: stats.pssMaxKiB,
    pssMaxMiB: stats.pssMaxKiB === null ? null : round(stats.pssMaxKiB / 1024, 1),
    pssPeakKiB: stats.pssMaxKiB,
    pssPeakMiB: stats.pssMaxKiB === null ? null : round(stats.pssMaxKiB / 1024, 1),
    pssMinKiB: stats.pssMinKiB,
    pssSamples: stats.pssSamples,
    pssCompleteSamples: stats.pssCompleteSamples,
    pssIncompleteSamples: stats.pssIncompleteSamples,
    pssSources: stats.pssSources,
    cpuTicks: stats.cpuTicks,
    cpuSeconds: stats.cpuSeconds,
    cpuPercentOfOneCore: stats.cpuPercentOfOneCore,
    cpuPercentOfMachine: stats.cpuPercentOfMachine,
    voluntaryCtxtSwitches: stats.voluntaryCtxtSwitches,
    nonvoluntaryCtxtSwitches: stats.nonvoluntaryCtxtSwitches,
    voluntaryPerSec: stats.voluntaryPerSec,
    processCountMedian: stats.processCountMedian,
    processes: stats.processes,
    samplerBusyMs: round(stats.samplerBusyMs, 2),
    samplerBusyPercentOfOneCore: stats.samplerBusyPercentOfOneCore,
    harnessCpuPercentOfOneCore: stats.harnessCpuPercentOfOneCore,
    sampleError: stats.error,
    ...extra,
  };
}

async function scenarioIdle(opts) {
  return withPackagedApp(opts, null, async (launched) => {
    await delay(opts.settleSeconds * 1000);
    const sampler = startTreeSampler(launched.appPid, {
      sampleMs: IDLE_SAMPLE_MS,
      pssEveryMs: IDLE_PSS_MS,
    });
    await delay(opts.idleSeconds * 1000);
    const stats = sampler.stop();
    if (stats.error) throw new Error(stats.error);
    if (stats.pssKiB === null) {
      throw new Error("Idle PSS was unavailable (smaps_rollup and smaps could not be read)");
    }
    return {
      ok: true,
      startupMs: launched.startupMs,
      settleSeconds: opts.settleSeconds,
      windowSeconds: opts.idleSeconds,
      ...publicSample(stats, { idlePssKiB: stats.pssKiB }),
    };
  });
}

async function seedStreamingSession({ agentDir, workspacePath, provider, modelId }) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const imported = await import("@earendil-works/pi-coding-agent");
    const SessionManager = imported.SessionManager ?? imported.default?.SessionManager;
    if (typeof SessionManager?.create !== "function") {
      throw new Error("SessionManager.create is unavailable from @earendil-works/pi-coding-agent");
    }
    const session = SessionManager.create(workspacePath);
    session.appendModelChange(provider, modelId);
    session.appendThinkingLevelChange("off");
    let timestamp = Date.now();
    const nextTimestamp = () => {
      timestamp += 1000;
      return timestamp;
    };
    const filler = "x".repeat(SEED_BODY_CHARS);
    for (let index = 0; index < SEED_MESSAGES; index += 1) {
      const text = `seed-${String(index).padStart(3, "0")} ${filler}`.slice(0, SEED_BODY_CHARS);
      const timestamp = nextTimestamp();
      if (index % 2 === 0) {
        session.appendMessage({ role: "user", content: text, timestamp });
      } else {
        session.appendMessage({
          role: "assistant",
          content: [{ type: "text", text }],
          api: "openai-completions",
          provider,
          model: modelId,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp,
        });
      }
    }
    session.appendSessionInfo("perf-streaming");
    return {
      sessionId: session.getSessionId(),
      sessionFile: session.getSessionFile(),
    };
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}

function startStreamingOpenAiServer({ chunks, intervalMs }) {
  let requests = 0;
  let completed = 0;
  const chunk = (delta, finishReason = null) =>
    `data: ${JSON.stringify({
      id: "bench",
      object: "chat.completion.chunk",
      created: 0,
      model: "stream",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      requests += 1;
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write(chunk({ role: "assistant", content: "" }));
      let sent = 0;
      let closed = false;
      const timer = setInterval(() => {
        if (closed || response.destroyed) {
          clearInterval(timer);
          return;
        }
        if (sent >= chunks) {
          clearInterval(timer);
          return;
        }
        response.write(chunk({ content: `tok${String(sent).padStart(3, "0")} ` }));
        sent += 1;
        if (sent === chunks) {
          clearInterval(timer);
          response.write(chunk({}, "stop"));
          response.end("data: [DONE]\n\n");
          completed += 1;
        }
      }, intervalMs);
      response.once("close", () => {
        closed = true;
        clearInterval(timer);
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        requests: () => requests,
        completed: () => completed,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

async function scenarioStreaming(opts) {
  const server = await startStreamingOpenAiServer({ chunks: STREAM_DELTAS, intervalMs: 10 });
  let seeded;
  try {
    return await withPackagedApp(
      opts,
      async (dirs) => {
        await writeFile(
          path.join(dirs.agentDir, "settings.json"),
          `${JSON.stringify(
            {
              defaultProvider: "bench",
              defaultModel: "stream",
              defaultThinkingLevel: "off",
              enabledModels: ["bench/stream"],
              cacheWarming: "off",
              extensions: [],
            },
            null,
            2,
          )}\n`,
        );
        await writeFile(
          path.join(dirs.agentDir, "models.json"),
          `${JSON.stringify(
            {
              providers: {
                bench: {
                  baseUrl: server.baseUrl,
                  api: "openai-completions",
                  apiKey: "unused",
                  models: [
                    {
                      id: "stream",
                      name: "Stream",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      contextWindow: 128000,
                      maxTokens: 4096,
                    },
                  ],
                },
              },
            },
            null,
            2,
          )}\n`,
        );
        const seedStarted = Date.now();
        seeded = await seedStreamingSession({
          agentDir: dirs.agentDir,
          workspacePath: dirs.workspacePath,
          provider: "bench",
          modelId: "stream",
        });
        seeded.diskMs = Date.now() - seedStarted;
      },
      async (launched, dirs) => {
        const rpc = launched.rpc;
        const seedLoadStarted = Date.now();
        const state = await rpc.request("pi-gui:add-workspace-path", {
          path: dirs.workspacePath,
        });
        const workspace = state?.workspaces?.find((entry) => entry.path === dirs.workspacePath);
        if (!workspace) throw new Error("Added workspace did not appear in state");
        const workspaceId = workspace.id;
        if (!workspace.sessions?.some((entry) => entry.id === seeded.sessionId)) {
          throw new Error("Seeded session was not discovered in the workspace");
        }
        if (state.selectedSessionId !== seeded.sessionId) {
          await rpc.request("pi-gui:select-session", {
            target: { workspaceId, sessionId: seeded.sessionId },
          });
        }
        const target = { workspaceId, sessionId: seeded.sessionId };
        const deadline = Date.now() + 30_000;
        let transcript = null;
        while (Date.now() < deadline) {
          const record = await rpc.request("pi-gui:selected-transcript-request", { target });
          if (record?.transcript?.length >= SEED_MESSAGES) {
            transcript = record;
            break;
          }
          await delay(50);
        }
        if (!transcript) throw new Error("Seeded transcript was not loaded by pi-core");
        const seedWallMs = Date.now() - seedLoadStarted;

        let runCompletedAt = null;
        let runFailure = null;
        const notificationCounts = { stateChanged: 0, transcriptChanged: 0 };
        const offNotify = rpc.onNotification((method, params) => {
          if (method === "pi-gui:state-changed") notificationCounts.stateChanged += 1;
          if (method === "pi-gui:selected-transcript-changed")
            notificationCounts.transcriptChanged += 1;
          if (method !== "pi-gui:session-event" || !params) return;
          if (
            params.sessionRef?.workspaceId !== workspaceId ||
            params.sessionRef?.sessionId !== seeded.sessionId
          ) {
            return;
          }
          if (params.type === "runCompleted") runCompletedAt = Date.now();
          if (params.type === "runFailed") {
            runFailure = params.error?.message ?? "run failed";
          }
        });
        let stats;
        let streamWallMs;
        try {
          const sampler = startTreeSampler(launched.appPid, {
            sampleMs: WORK_SAMPLE_MS,
            pssEveryMs: WORK_PSS_MS,
          });
          const streamStarted = Date.now();
          let submitError = null;
          const submit = rpc
            .request(
              "pi-gui:submit-composer",
              { target, text: "Stream the 150 token benchmark reply." },
              120_000,
            )
            .catch((error) => {
              submitError = error;
            });
          const streamDeadline = Date.now() + 120_000;
          while (Date.now() < streamDeadline && !runCompletedAt && !runFailure && !submitError) {
            await delay(25);
          }
          if (runFailure) throw new Error(`Streaming run failed: ${runFailure}`);
          if (submitError) throw submitError;
          if (!runCompletedAt) throw new Error("Streaming run did not complete");
          streamWallMs = runCompletedAt - streamStarted;
          await submit;
          // Let the final transcript/state pushes reach and paint in WebKitGTK.
          await delay(250);
          stats = sampler.stop();
        } catch (error) {
          offNotify();
          throw error;
        }
        offNotify();
        if (stats.error) throw new Error(stats.error);
        const finalRecord = await rpc.request("pi-gui:selected-transcript-request", { target });
        const lastAssistant = [...(finalRecord?.transcript ?? [])]
          .reverse()
          .find((item) => item.kind === "message" && item.role === "assistant");
        if (!String(lastAssistant?.text ?? "").includes("tok149")) {
          throw new Error("Final streamed token tok149 did not land in the transcript");
        }
        return {
          ok: true,
          startupMs: launched.startupMs,
          seedWallMs,
          seedDiskMs: seeded.diskMs,
          streamWallMs,
          seedCount: SEED_MESSAGES,
          deltaCount: STREAM_DELTAS,
          seedBodyChars: SEED_BODY_CHARS,
          providerRequests: server.requests(),
          providerCompleted: server.completed(),
          notificationsDuringStream: notificationCounts,
          ...publicSample(stats, {
            pssHeadlineKiB: stats.pssMaxKiB,
            pssHeadlineMiB: stats.pssMaxKiB === null ? null : round(stats.pssMaxKiB / 1024, 1),
          }),
        };
      },
    );
  } finally {
    await server.close().catch(() => undefined);
  }
}

function collectTerminalOutput(rpc) {
  const streams = new Map();
  const stateFor = (terminalId) => {
    let state = streams.get(terminalId);
    if (!state) {
      state = { tail: "", sawTermNumber: false, sawTermDone: false, totalChars: 0 };
      streams.set(terminalId, state);
    }
    return state;
  };
  const off = rpc.onNotification((method, params) => {
    if (method !== "pi-gui:terminal-data" || typeof params?.terminalId !== "string") return;
    const state = stateFor(params.terminalId);
    const data = String(params.data ?? "");
    state.totalChars += data.length;
    state.tail = (state.tail + data).slice(-16384);
    if (!state.sawTermNumber && /(?:^|[\r\n])2000000\r?\n/.test(state.tail)) {
      state.sawTermNumber = true;
    }
    if (state.sawTermNumber && /(?:^|[\r\n])__PI_TERM_DONE__\r?(?:\n|$)/.test(state.tail)) {
      state.sawTermDone = true;
    }
  });
  return {
    tail(terminalId) {
      return streams.get(terminalId)?.tail ?? "";
    },
    done(terminalId) {
      const state = streams.get(terminalId);
      return Boolean(state?.sawTermNumber && state.sawTermDone);
    },
    totalChars(terminalId) {
      return streams.get(terminalId)?.totalChars ?? 0;
    },
    off,
  };
}

async function scenarioTerminal(opts) {
  return withPackagedApp(opts, null, async (launched, dirs) => {
    const rpc = launched.rpc;
    const state = await rpc.request("pi-gui:add-workspace-path", {
      path: dirs.workspacePath,
    });
    const workspace = state?.workspaces?.find((entry) => entry.path === dirs.workspacePath);
    if (!workspace) throw new Error("Added workspace did not appear in state");
    const workspaceId = workspace.id;
    const collector = collectTerminalOutput(rpc);
    let terminalId = null;
    let stats;
    let elapsedMs;
    let outputChars = 0;
    try {
      const panel = await rpc.request("pi-gui:terminal-create-session", {
        workspaceId,
        terminalScopeId: "perf-terminal",
        size: { cols: 120, rows: 40 },
      });
      terminalId = panel?.activeSessionId ?? panel?.sessions?.[0]?.id;
      if (!terminalId) throw new Error("terminal-create-session returned no terminal id");
      const sampler = startTreeSampler(launched.appPid, {
        sampleMs: WORK_SAMPLE_MS,
        pssEveryMs: WORK_PSS_MS,
      });
      const command = "seq 1 2000000; echo __PI_TERM_DONE__";
      const started = Date.now();
      try {
        await rpc.request("pi-gui:terminal-write", { terminalId, data: `${command}\n` });
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          if (collector.done(terminalId)) break;
          await delay(50);
        }
        if (!collector.done(terminalId)) {
          throw new Error(
            `Terminal did not finish (tail: ${JSON.stringify(collector.tail(terminalId).slice(-200))})`,
          );
        }
        elapsedMs = Date.now() - started;
        outputChars = collector.totalChars(terminalId);
      } finally {
        stats = sampler.stop();
      }
    } finally {
      collector.off();
      if (terminalId) {
        await rpc.request("pi-gui:terminal-close-session", { terminalId }).catch(() => undefined);
      }
    }
    if (stats.error) throw new Error(stats.error);
    return {
      ok: true,
      startupMs: launched.startupMs,
      elapsedMs,
      command: "seq 1 2000000; echo __PI_TERM_DONE__",
      terminalOutputChars: outputChars,
      ...publicSample(stats, {
        pssHeadlineKiB: stats.pssMaxKiB,
        pssHeadlineMiB: stats.pssMaxKiB === null ? null : round(stats.pssMaxKiB / 1024, 1),
      }),
    };
  });
}

function measureRendererBundle() {
  const distDir = path.join(linuxDir, "dist");
  const assetsDir = path.join(distDir, "assets");
  const htmlPath = path.join(distDir, "index.html");
  if (!existsSync(assetsDir)) throw new Error(`Renderer build output is missing: ${assetsDir}`);
  if (!existsSync(htmlPath)) throw new Error(`Renderer index.html is missing: ${htmlPath}`);
  const assets = readdirSync(assetsDir)
    .filter((name) => name.endsWith(".js") || name.endsWith(".css"))
    .map((name) => {
      const bytes = readFileSync(path.join(assetsDir, name));
      return {
        name,
        bytes: bytes.length,
        gzipBytes: gzipSync(bytes, { level: 9 }).length,
      };
    })
    .sort((a, b) => b.gzipBytes - a.gzipBytes);
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const html = readFileSync(htmlPath, "utf8");
  const referenced = [];
  const addReference = (ref) => {
    if (!ref || /^[a-z]+:/i.test(ref) || ref.startsWith("//")) return;
    const clean = ref.split("?")[0].split("#")[0];
    const name = path.basename(clean);
    const asset = byName.get(name);
    if (asset && asset.name.endsWith(".js")) referenced.push(asset);
  };
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    addReference(src);
  }
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel\s*=\s*["'][^"']*modulepreload[^"']*["']/i.test(tag)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    addReference(href);
  }
  const uniqueEntry = [...new Map(referenced.map((asset) => [asset.name, asset])).values()];
  const js = assets.filter((asset) => asset.name.endsWith(".js"));
  const css = assets.filter((asset) => asset.name.endsWith(".css"));
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  const entryJsBytes = sum(uniqueEntry, "bytes");
  const entryJsGzipBytes = sum(uniqueEntry, "gzipBytes");
  const totalJsBytes = sum(js, "bytes");
  const totalJsGzipBytes = sum(js, "gzipBytes");
  const cssBytes = sum(css, "bytes");
  const cssGzipBytes = sum(css, "gzipBytes");
  return {
    ok: true,
    gzipLevel: 9,
    entryJsBytes,
    entryJsGzipBytes,
    totalJsBytes,
    totalJsGzipBytes,
    cssBytes,
    cssGzipBytes,
    rendererJsBytes: totalJsBytes,
    rendererJsGzipBytes: totalJsGzipBytes,
    rendererCssBytes: cssBytes,
    rendererCssGzipBytes: cssGzipBytes,
    entryJs: uniqueEntry.length === 1 ? uniqueEntry[0] : null,
    entryAssets: uniqueEntry,
    assets,
    pssHeadlineKiB: null,
  };
}

async function duBytes(target) {
  const directory = statSync(target).isDirectory();
  const { stdout } = await execFileAsync("du", directory ? ["-sb", target] : ["-b", target], {
    encoding: "utf8",
  });
  const line = stdout.trim().split("\n").at(-1) ?? "";
  const bytes = Number(line.trim().split(/\s+/)[0]);
  if (!Number.isFinite(bytes)) throw new Error(`du failed for ${target}: ${stdout}`);
  return bytes;
}

async function duHuman(target) {
  const { stdout } = await execFileAsync("du", ["-sh", target], { encoding: "utf8" });
  return stdout.trim().split(/\s+/)[0] ?? null;
}

async function scenarioPackage() {
  const linuxPackage = JSON.parse(readFileSync(path.join(linuxDir, "package.json"), "utf8"));
  const version = linuxPackage.version;
  const releaseDir = path.join(linuxDir, "release");
  const appImagePath = path.join(releaseDir, `pi-gui-${version}-x86_64.AppImage`);
  const debPath = path.join(releaseDir, `pi-gui_${version}_amd64.deb`);
  const unpackedPath = path.join(releaseDir, "linux-unpacked");
  for (const target of [appImagePath, debPath, unpackedPath]) {
    if (!existsSync(target)) throw new Error(`Packaged artifact is missing: ${target}`);
  }
  const appImageBytes = await duBytes(appImagePath);
  const debBytes = await duBytes(debPath);
  const unpackedDuBytes = await duBytes(unpackedPath);
  return {
    ok: true,
    appImageBytes,
    debBytes,
    unpackedDuBytes,
    appImage: { path: path.relative(repoRoot, appImagePath), bytes: appImageBytes },
    deb: { path: path.relative(repoRoot, debPath), bytes: debBytes },
    unpacked: {
      path: path.relative(repoRoot, unpackedPath),
      duBytes: unpackedDuBytes,
      duHuman: await duHuman(unpackedPath),
    },
    pssHeadlineKiB: null,
  };
}

/* ── Reporting ───────────────────────────────────────────── */

function runsFor(scenario, opts) {
  if (scenario === "smoke" || scenario === "bundle" || scenario === "package") {
    return opts.runs ?? 1;
  }
  return opts.runs ?? 5;
}

function summarize(runs, keys) {
  const okRuns = runs.filter((run) => run.ok);
  const summary = {};
  for (const key of keys) {
    const values = okRuns
      .map((run) => run[key])
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    summary[key] = {
      median: median(values),
      min: values.length > 0 ? Math.min(...values) : null,
      max: values.length > 0 ? Math.max(...values) : null,
      n: values.length,
    };
  }
  return summary;
}

const SUMMARY_KEYS = {
  smoke: ["startupMs", "orphanProcesses"],
  idle: [
    "startupMs",
    "pssHeadlineKiB",
    "pssHeadlineMiB",
    "cpuPercentOfOneCore",
    "voluntaryCtxtSwitches",
    "processCountMedian",
  ],
  streaming: [
    "startupMs",
    "seedWallMs",
    "seedDiskMs",
    "streamWallMs",
    "pssPeakKiB",
    "pssPeakMiB",
    "pssHeadlineKiB",
    "cpuPercentOfOneCore",
  ],
  terminal: [
    "startupMs",
    "elapsedMs",
    "pssPeakKiB",
    "pssPeakMiB",
    "pssHeadlineKiB",
    "cpuPercentOfOneCore",
  ],
  bundle: [
    "entryJsGzipBytes",
    "entryJsBytes",
    "totalJsGzipBytes",
    "totalJsBytes",
    "cssGzipBytes",
    "rendererJsGzipBytes",
    "rendererCssGzipBytes",
  ],
  package: ["appImageBytes", "debBytes", "unpackedDuBytes"],
};

function printHuman(report) {
  const line = (label, summary, suffix = "") => {
    if (!summary || summary.median === null || summary.median === undefined) return;
    process.stderr.write(`${label}: median ${summary.median}${suffix} (n=${summary.n})\n`);
  };
  process.stderr.write(`\n${report.scenario}: ${report.okRuns}/${report.results.length} runs ok\n`);
  line("  startup ms", report.summary.startupMs);
  line("  idle PSS KiB", report.summary.pssHeadlineKiB);
  line("  idle PSS MiB", report.summary.pssHeadlineMiB);
  line("  peak PSS KiB", report.summary.pssPeakKiB);
  line("  peak PSS MiB", report.summary.pssPeakMiB);
  line("  CPU % of one core", report.summary.cpuPercentOfOneCore);
  line("  voluntary context switches", report.summary.voluntaryCtxtSwitches);
  line("  process count", report.summary.processCountMedian);
  line("  seed ms", report.summary.seedWallMs);
  line("  stream ms", report.summary.streamWallMs);
  line("  terminal ms", report.summary.elapsedMs);
  line("  entry JS gzip bytes", report.summary.entryJsGzipBytes);
  line("  total JS gzip bytes", report.summary.totalJsGzipBytes);
  line("  CSS gzip bytes", report.summary.cssGzipBytes);
  line("  AppImage bytes", report.summary.appImageBytes);
  line("  deb bytes", report.summary.debBytes);
  line("  unpacked du -sb", report.summary.unpackedDuBytes);
  line("  orphan processes", report.summary.orphanProcesses);
}

async function measureScenario(scenario, opts) {
  const runs = runsFor(scenario, opts);
  const results = [];
  for (let index = 0; index < runs; index += 1) {
    process.stderr.write(`${scenario} run ${index + 1}/${runs}\n`);
    try {
      let result;
      if (scenario === "smoke") result = await scenarioSmoke(opts);
      else if (scenario === "idle") result = await scenarioIdle(opts);
      else if (scenario === "streaming") result = await scenarioStreaming(opts);
      else if (scenario === "terminal") result = await scenarioTerminal(opts);
      else if (scenario === "bundle") result = measureRendererBundle();
      else if (scenario === "package") result = await scenarioPackage();
      else throw new Error(`No runtime for ${scenario}`);
      results.push({ index, ...result });
    } catch (error) {
      results.push({
        index,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        stderrTail: error?.stderrTail,
      });
    }
  }
  const summary = summarize(results, SUMMARY_KEYS[scenario] ?? []);
  const report = {
    harness: "scripts/perf/measure-linux-app.mjs",
    scenario,
    measuredAt: new Date().toISOString(),
    machine: machineInfo(opts),
    launch:
      scenario === "bundle" || scenario === "package"
        ? null
        : {
            bin: path.relative(repoRoot, opts.bin),
            isolated: true,
            userDataEnv: "PI_APP_USER_DATA_DIR",
            coreDataEnv: "PI_CORE_DATA_DIR",
            coreSocketEnv: "PI_CORE_SOCKET",
            agentDirEnv: "PI_CODING_AGENT_DIR",
            sampling:
              scenario === "idle"
                ? { sampleMs: IDLE_SAMPLE_MS, pssEveryMs: IDLE_PSS_MS }
                : { sampleMs: WORK_SAMPLE_MS, pssEveryMs: WORK_PSS_MS },
          },
    runs: results.length,
    okRuns: results.filter((run) => run.ok).length,
    summary,
    results,
  };
  printHuman(report);
  return report;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(helpText());
    return;
  }
  if (process.platform !== "linux") {
    throw new Error("This harness reads /proc and only runs on Linux");
  }
  if (opts.scenario !== "bundle" && opts.scenario !== "package" && !existsSync(opts.bin)) {
    throw new Error(`Packaged binary does not exist: ${opts.bin}`);
  }
  const document = await measureScenario(opts.scenario, opts);
  const json = `${JSON.stringify(document, null, 2)}\n`;
  if (opts.out) {
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(opts.out, json);
    process.stderr.write(`Wrote ${opts.out}\n`);
  }
  process.stdout.write(json);
  if (document.okRuns < 1) process.exitCode = 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  if (error?.stderrTail?.length) {
    process.stderr.write(`${error.stderrTail.slice(-20).join("\n")}\n`);
  }
  process.exit(1);
});
