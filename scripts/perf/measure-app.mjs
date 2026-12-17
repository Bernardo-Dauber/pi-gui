#!/usr/bin/env node
/**
 * Linux performance harness for the current Electron pi-gui app.
 *
 *   node scripts/perf/measure-app.mjs --scenario idle --runs 5
 *
 * Measures the built app (apps/desktop/out). It does not change app runtime
 * behavior. Workload scenarios reuse the existing test hooks
 * (PI_APP_TEST_MODE=foreground) and the streaming / parallel-children perf specs.
 *
 * When DISPLAY and WAYLAND_DISPLAY are unset, the process re-execs under xvfb-run.
 * Stdout is one JSON document. Progress goes to stderr.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  clkTck,
  median,
  parseProcStat,
  processStartWallMs,
  readProcessTree,
  readUptimeSeconds,
  startTreeSampler,
} from "./proc-metrics.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const desktopDir = path.join(repoRoot, "apps", "desktop");
const releaseDir = path.join(desktopDir, "release");
const rendererDir = path.join(desktopDir, "out", "renderer");
const requireFromDesktop = createRequire(path.join(desktopDir, "package.json"));

const SCENARIOS = ["idle", "streaming", "terminal", "parallel", "bundle", "package", "all"];
const UI_READY_SELECTOR = [
  "[data-testid='composer']",
  "[data-testid='sidebar-toggle']",
  "[data-testid='new-thread-logo']",
  "[data-testid='empty-state']",
].join(", ");
const UI_READY_SIGNAL =
  "window.piApp plus a shell node (composer, sidebar-toggle, new-thread-logo, or empty-state)";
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

// Stat snapshots are cheap. PSS walks page tables, so it stays on a slower cadence.
// Idle processes live for the whole window, so a few seconds between stat reads
// still sums utime+stime exactly. Workloads sample faster to catch short-lived children.
const IDLE_SAMPLE_MS = 2000;
const IDLE_PSS_MS = 10_000;
const WORK_SAMPLE_MS = 1000;
const WORK_PSS_MS = 5000;

function parseArgs(argv) {
  const opts = {
    scenario: "idle",
    runs: null,
    settleSeconds: 30,
    idleSeconds: 60,
    out: null,
    keepUserData: false,
    disableGpu: "auto",
    noSandbox: "auto",
    skipBuild: false,
    seed: numberFromEnv("PERF_SEED", 120),
    deltas: numberFromEnv("PERF_DELTAS", 150),
    body: numberFromEnv("PERF_BODY", 2400),
    children: numberFromEnv("PERF_CHILDREN", 3),
    tokens: numberFromEnv("PERF_TOKENS", 300),
    tokenMs: numberFromEnv("PERF_TOKEN_MS", 15),
    parentLines: numberFromEnv("PERF_PARENT_LINES", 4000),
    terminalCommand: "seq 1 2000000",
    terminalExpect: "2000000",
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
      case "--keep-user-data":
        opts.keepUserData = true;
        break;
      case "--disable-gpu":
        opts.disableGpu = take();
        break;
      case "--no-sandbox":
        opts.noSandbox = take();
        break;
      case "--skip-build":
        opts.skipBuild = true;
        break;
      case "--seed":
        opts.seed = Number(take());
        break;
      case "--deltas":
        opts.deltas = Number(take());
        break;
      case "--body":
        opts.body = Number(take());
        break;
      case "--children":
        opts.children = Number(take());
        break;
      case "--tokens":
        opts.tokens = Number(take());
        break;
      case "--token-ms":
        opts.tokenMs = Number(take());
        break;
      case "--parent-lines":
        opts.parentLines = Number(take());
        break;
      case "--terminal-command":
        opts.terminalCommand = take();
        break;
      case "--terminal-expect":
        opts.terminalExpect = take();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!SCENARIOS.includes(opts.scenario)) {
    throw new Error(`Unknown scenario ${opts.scenario}. Expected ${SCENARIOS.join(", ")}`);
  }
  for (const [name, value] of [
    ["runs", opts.runs],
    ["settle-seconds", opts.settleSeconds],
    ["idle-seconds", opts.idleSeconds],
    ["seed", opts.seed],
    ["deltas", opts.deltas],
    ["body", opts.body],
    ["children", opts.children],
    ["tokens", opts.tokens],
    ["token-ms", opts.tokenMs],
    ["parent-lines", opts.parentLines],
  ]) {
    if (value === null) continue;
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid --${name}`);
  }
  if (opts.runs !== null && (!Number.isInteger(opts.runs) || opts.runs < 1)) {
    throw new Error("--runs must be a positive integer");
  }
  if (!["auto", "always", "never"].includes(opts.disableGpu)) {
    throw new Error("--disable-gpu must be auto, always, or never");
  }
  if (!["auto", "always", "never"].includes(opts.noSandbox)) {
    throw new Error("--no-sandbox must be auto, always, or never");
  }
  return opts;
}

function numberFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Invalid ${name}=${raw}`);
  return value;
}

function helpText() {
  return `Usage: node scripts/perf/measure-app.mjs --scenario <name> [options]

Scenarios:
  idle        Settled app. Default 30s settle + 60s window. PSS, CPU, startup.
  streaming   Long thread then a delta burst (same shape as tests/perf/streaming-profile.spec.ts).
  terminal    Integrated terminal running \`seq 1 2000000\`.
  parallel    3 orchestration children against a local gated server
              (adapted from tests/perf/parallel-children-profile.spec.ts).
  bundle      gzip -9 size of the Vite renderer assets.
  package     pnpm --filter @pi-gui/desktop package:linux, then du -b (files), du -sb and du -sh (unpacked).
  all         Every scenario above.

Options:
  --runs N                 Runtime scenarios default to 5. bundle and package default to 1.
  --settle-seconds N       Idle settle before the window (default 30).
  --idle-seconds N         Idle measurement window (default 60).
  --out file.json          Also write the JSON document to this path.
  --skip-build             Use apps/desktop/out as it is.
  --keep-user-data         Leave the isolated PI_APP_USER_DATA_DIR in place.
  --disable-gpu auto|always|never
                           auto passes --disable-gpu when /dev/dri is missing.
  --no-sandbox auto|always|never
                           auto retries the launch probe with --no-sandbox if sandbox startup fails.
  --seed N --deltas N --body N
  --children N --tokens N --token-ms N --parent-lines N
  --terminal-command CMD --terminal-expect TEXT

Stdout is the JSON report. A missing DISPLAY re-execs this command under xvfb-run -a.
`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function machineInfo() {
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
    wayland: process.env.WAYLAND_DISPLAY ?? null,
    desktop: process.env.XDG_CURRENT_DESKTOP ?? null,
    sessionType: process.env.XDG_SESSION_TYPE ?? null,
    xvfb: process.env.PI_PERF_XVFB_CHILD === "1",
    dri: existsSync("/dev/dri"),
  };
}

function electronExecutable() {
  const resolved = requireFromDesktop("electron");
  if (typeof resolved !== "string" || !existsSync(resolved)) {
    throw new Error("Electron is not installed. Run pnpm install from the repo root.");
  }
  return resolved;
}

function chromeArgsFor(opts) {
  const args = [];
  const disableGpu =
    opts.disableGpu === "always" || (opts.disableGpu === "auto" && !existsSync("/dev/dri"));
  if (disableGpu) args.push("--disable-gpu");
  if (opts.noSandbox === "always") args.push("--no-sandbox");
  return args;
}

function appEnvironment({ userDataDir, agentDir, workspacePath, testMode }) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  delete env.NODE_OPTIONS;
  for (const key of Object.keys(env)) {
    if (key.endsWith("_API_KEY") || PROVIDER_ENV.includes(key)) delete env[key];
  }
  env.PI_APP_USER_DATA_DIR = userDataDir;
  env.PI_CODING_AGENT_DIR = agentDir;
  env.PI_APP_INITIAL_WORKSPACES = workspacePath;
  env.PI_APP_OPEN_DEVTOOLS = "0";
  if (testMode) env.PI_APP_TEST_MODE = testMode;
  else delete env.PI_APP_TEST_MODE;
  return env;
}

async function prepareIsolatedDirs() {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "pi-gui-perf-"));
  const agentDir = path.join(userDataDir, "agent");
  const workspacePath = path.join(userDataDir, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  await writeFile(path.join(agentDir, "auth.json"), "{}\n");
  await writeFile(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify({ defaultThinkingLevel: "medium", enabledModels: [] }, null, 2)}\n`,
  );
  await writeFile(path.join(workspacePath, "README.md"), "# perf workspace\n");
  return { userDataDir, agentDir, workspacePath };
}

async function removeIsolatedDir(dir) {
  const root = await import("node:fs").then((fs) => fs.realpathSync(os.tmpdir()));
  const target = await import("node:fs").then((fs) => fs.realpathSync(dir));
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Refusing to delete ${target}`);
  }
  await rm(target, { recursive: true, force: true });
}

async function loadElectron() {
  try {
    const playwright = await import("playwright");
    if (!playwright._electron) throw new Error("playwright._electron is missing");
    return playwright._electron;
  } catch (error) {
    const wrapped = new Error(
      `Could not load playwright (${error instanceof Error ? error.message : error}). Run pnpm install.`,
    );
    throw wrapped;
  }
}

function allowLongEvaluate(app) {
  const settings = app?._timeoutSettings;
  if (typeof settings?.setDefaultTimeout === "function") {
    settings.setDefaultTimeout(600_000);
  }
}

async function waitForUiReady(app) {
  const deadline = Date.now() + 45_000;
  let page;
  while (Date.now() < deadline) {
    page = app.windows().find((candidate) => {
      const url = candidate.url();
      return url !== "" && url !== "about:blank";
    });
    if (page) break;
    await delay(50);
  }
  if (!page) {
    const urls = app.windows().map((candidate) => candidate.url() || "<empty>");
    throw new Error(`Renderer window did not appear (urls: ${urls.join(", ") || "<none>"})`);
  }
  await page.waitForFunction(
    (selector) => {
      const bridge = window.piApp;
      return Boolean(bridge) && document.querySelector(selector) !== null;
    },
    UI_READY_SELECTOR,
    { timeout: 30_000, polling: 50 },
  );
  return page;
}

async function launchApp({ dirs, testMode, chromeArgs }) {
  const electron = await loadElectron();
  const stderr = [];
  const connectStarted = Date.now();
  let app;
  try {
    app = await electron.launch({
      executablePath: electronExecutable(),
      args: [desktopDir, ...chromeArgs],
      cwd: desktopDir,
      env: appEnvironment({ ...dirs, testMode }),
      timeout: 60_000,
    });
  } catch (error) {
    const wrapped = new Error(
      `Electron launch failed: ${error instanceof Error ? error.message : error}`,
    );
    wrapped.stderrTail = stderr;
    throw wrapped;
  }
  allowLongEvaluate(app);
  app.process().stderr?.on("data", (chunk) => {
    for (const line of chunk.toString().split("\n")) {
      if (!line) continue;
      stderr.push(line);
    }
    if (stderr.length > 50) stderr.splice(0, stderr.length - 50);
  });
  app.process().once("exit", (code, signal) => {
    stderr.push(`electron exit code=${code ?? "null"} signal=${signal ?? "null"}`);
  });
  let page;
  try {
    page = await waitForUiReady(app);
  } catch (error) {
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    wrapped.stderrTail = stderr.slice();
    try {
      await closeApp(app);
    } catch {
      // The original UI-ready error is the one to report.
    }
    throw wrapped;
  }
  const observedAt = Date.now();
  const rootPid = app.process().pid;
  if (!rootPid) throw new Error("Electron did not expose a pid");
  const stat = parseProcStat(readFileSync(`/proc/${rootPid}/stat`, "utf8"));
  if (!stat) throw new Error(`Could not parse /proc/${rootPid}/stat`);
  const nowMs = Date.now();
  const processStart = processStartWallMs({
    starttimeTicks: stat.starttime,
    hz: clkTck(),
    uptimeSeconds: readUptimeSeconds(),
    nowMs,
  });
  const versions = await app.evaluate(() => ({
    electron: process.versions.electron ?? null,
    chrome: process.versions.chrome ?? null,
    node: process.versions.node,
  }));
  return {
    app,
    page,
    rootPid,
    startupMs: observedAt - processStart,
    playwrightConnectMs: observedAt - connectStarted,
    versions,
    stderr,
    uiReadySignal: UI_READY_SIGNAL,
  };
}

async function closeApp(app) {
  const pid = app.process()?.pid;
  let timer;
  const closed = app.close().then(
    () => true,
    () => false,
  );
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), 15_000);
  });
  const exited = await Promise.race([closed, timedOut]);
  clearTimeout(timer);
  if (!exited && pid) signalTree(pid);
}

function signalTree(pid) {
  try {
    const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (stat?.pgrp === pid) {
      process.kill(-pid, "SIGKILL");
      return;
    }
  } catch {
    // The process is already gone, or it was not a group leader.
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

async function probeSandbox(opts, chromeArgs) {
  if (opts.noSandbox !== "auto" || chromeArgs.includes("--no-sandbox")) {
    return { chromeArgs, probe: "skipped" };
  }
  const dirs = await prepareIsolatedDirs();
  try {
    const launched = await launchApp({ dirs, testMode: undefined, chromeArgs });
    await closeApp(launched.app);
    return { chromeArgs, probe: "sandbox-ok" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Sandbox launch probe failed (${message}). Retrying with --no-sandbox.\n`);
    return {
      chromeArgs: [...chromeArgs, "--no-sandbox"],
      probe: "retried-no-sandbox",
      probeError: message,
    };
  } finally {
    if (!opts.keepUserData) await removeIsolatedDir(dirs.userDataDir).catch(() => undefined);
  }
}

async function withApp(opts, { testMode, chromeArgs }, run) {
  const dirs = await prepareIsolatedDirs();
  let launched;
  try {
    launched = await launchApp({ dirs, testMode, chromeArgs });
    const result = await run(launched, dirs);
    return {
      ok: true,
      startupMs: round(launched.startupMs, 1),
      playwrightConnectMs: launched.playwrightConnectMs,
      uiReadySignal: launched.uiReadySignal,
      electron: launched.versions.electron,
      chrome: launched.versions.chrome,
      electronNode: launched.versions.node,
      userDataDir: opts.keepUserData ? dirs.userDataDir : undefined,
      ...result,
    };
  } catch (error) {
    const wrapped = error instanceof Error ? error : new Error(String(error));
    if (!wrapped.stderrTail && launched?.stderr) wrapped.stderrTail = launched.stderr.slice();
    throw wrapped;
  } finally {
    if (launched?.app) await closeApp(launched.app).catch(() => undefined);
    if (!opts.keepUserData) await removeIsolatedDir(dirs.userDataDir).catch(() => undefined);
  }
}

function publicSample(sample, extra = {}) {
  return {
    ...extra,
    wallMs: sample.wallMs,
    pssKiB: sample.pssKiB,
    pssMinKiB: sample.pssMinKiB,
    pssMaxKiB: sample.pssMaxKiB,
    pssSamples: sample.pssSamples,
    pssCompleteSamples: sample.pssCompleteSamples,
    pssIncompleteSamples: sample.pssIncompleteSamples,
    pssSources: sample.pssSources,
    cpuTicks: sample.cpuTicks,
    cpuSeconds: sample.cpuSeconds,
    cpuPercentOfOneCore: sample.cpuPercentOfOneCore,
    cpuPercentOfMachine: sample.cpuPercentOfMachine,
    voluntaryCtxtSwitches: sample.voluntaryCtxtSwitches,
    nonvoluntaryCtxtSwitches: sample.nonvoluntaryCtxtSwitches,
    voluntaryPerSec: sample.voluntaryPerSec,
    processCountMedian: sample.processCountMedian,
    processes: sample.processes,
    samplerBusyMs: round(sample.samplerBusyMs, 2),
    samplerBusyPercentOfOneCore: sample.samplerBusyPercentOfOneCore,
    harnessCpuPercentOfOneCore: sample.harnessCpuPercentOfOneCore,
    sampleError: sample.error,
  };
}

async function scenarioIdle(opts, chromeArgs) {
  return withApp(opts, { testMode: undefined, chromeArgs }, async (launched) => {
    await delay(opts.settleSeconds * 1000);
    const sample = startTreeSampler(launched.rootPid, {
      sampleMs: IDLE_SAMPLE_MS,
      pssEveryMs: IDLE_PSS_MS,
    });
    await delay(opts.idleSeconds * 1000);
    const stats = sample.stop();
    if (stats.error) throw new Error(stats.error);
    if (stats.pssKiB === null) {
      throw new Error("Idle PSS was unavailable (smaps_rollup and smaps could not be read)");
    }
    return publicSample(stats, {
      settleSeconds: opts.settleSeconds,
      windowSeconds: opts.idleSeconds,
      cdpCommandsDuringWindow: 0,
      pssHeadlineKiB: stats.pssKiB,
    });
  });
}

async function runMainJob(app, payload, start) {
  await app.evaluate(start, payload);
  const started = Date.now();
  let polls = 0;
  while (Date.now() - started < 600_000) {
    polls += 1;
    const job = await app.evaluate(() => {
      const current = globalThis.__piPerfJob;
      if (!current) return null;
      return {
        done: current.done,
        error: current.error,
        wallMs: current.wallMs,
      };
    });
    if (!job) throw new Error("Main-process perf job was not installed");
    if (job.done) {
      if (job.error) throw new Error(job.error);
      return { wallMs: job.wallMs, polls };
    }
    await delay(250);
  }
  throw new Error("Main-process perf job timed out");
}

async function scenarioStreaming(opts, chromeArgs) {
  return withApp(opts, { testMode: "foreground", chromeArgs }, async (launched, dirs) => {
    const session = await createMeasuredSession(
      launched.page,
      dirs.workspacePath,
      "perf-streaming",
    );
    const seed = await runMainJob(
      launched.app,
      {
        phase: "seed",
        sessionRef: { workspaceId: session.workspaceId, sessionId: session.sessionId },
        workspace: {
          workspaceId: session.workspaceId,
          path: session.workspacePath,
          displayName: session.workspaceName,
        },
        title: session.title,
        seedCount: opts.seed,
        bodyChars: opts.body,
      },
      mainStreamingJob,
    );
    const beforeTree = readProcessTree(launched.rootPid, true);
    const pssBeforeStreamKiB =
      beforeTree && beforeTree.every((entry) => typeof entry.pssKb === "number")
        ? beforeTree.reduce((sum, entry) => sum + entry.pssKb, 0)
        : null;
    const sample = startTreeSampler(launched.rootPid, {
      sampleMs: WORK_SAMPLE_MS,
      pssEveryMs: WORK_PSS_MS,
    });
    let stream;
    let stats;
    try {
      stream = await runMainJob(
        launched.app,
        {
          phase: "stream",
          sessionRef: { workspaceId: session.workspaceId, sessionId: session.sessionId },
          workspace: {
            workspaceId: session.workspaceId,
            path: session.workspacePath,
            displayName: session.workspaceName,
          },
          title: session.title,
          deltaCount: opts.deltas,
        },
        mainStreamingJob,
      );
    } finally {
      stats = sample.stop();
    }
    if (stats.error) throw new Error(stats.error);
    return publicSample(stats, {
      seedCount: opts.seed,
      deltaCount: opts.deltas,
      bodyChars: opts.body,
      seedWallMs: seed.wallMs,
      streamWallMs: stream.wallMs,
      cdpPollsDuringStream: stream.polls,
      pssBeforeStreamKiB,
      pssHeadlineKiB: stats.pssMaxKiB,
      workload:
        "streaming-profile long thread: seed messages, then assistantDelta + sessionUpdated pairs",
    });
  });
}

async function createMeasuredSession(page, workspacePath, title) {
  return page.evaluate(
    async ({ workspacePath: targetPath, title: targetTitle }) => {
      const bridge = window.piApp;
      if (!bridge) throw new Error("piApp IPC bridge is unavailable");
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const state = await bridge.getState();
        const workspace =
          state.workspaces.find((entry) => entry.path === targetPath) ??
          (state.workspaces.length === 1 ? state.workspaces[0] : null);
        if (workspace) {
          await bridge.createSession({ workspaceId: workspace.id, title: targetTitle });
          const next = await bridge.getState();
          const selected = workspace.id;
          const session =
            next.workspaces
              .find((entry) => entry.id === selected)
              ?.sessions.find((entry) => entry.id === next.selectedSessionId) ?? null;
          if (!next.selectedSessionId || !session) {
            throw new Error("Created session was not selected");
          }
          return {
            workspaceId: selected,
            workspacePath: workspace.path,
            workspaceName: workspace.name,
            sessionId: next.selectedSessionId,
            title: session.title,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("Initial workspace did not appear");
    },
    { workspacePath, title },
  );
}

/**
 * Runs in the Electron main process. Playwright serializes this function, so it
 * cannot close over harness imports. The job keeps running after evaluate returns.
 */
async function mainStreamingJob(_electron, payload) {
  const hooks = globalThis.__PI_APP_TEST_HOOKS;
  if (!hooks?.emitSessionEvent) throw new Error("Test session-event hook is unavailable");
  const job = { done: false, error: null, wallMs: null };
  globalThis.__piPerfJob = job;
  const { sessionRef, workspace, title } = payload;
  const snapshot = (status, at, preview, runId) => ({
    ref: sessionRef,
    workspace,
    title,
    status,
    updatedAt: at,
    preview,
    ...(status === "running" ? { runningRunId: runId } : {}),
  });
  void (async () => {
    const started = Date.now();
    try {
      if (payload.phase === "seed") {
        for (let index = 0; index < payload.seedCount; index += 1) {
          const filler = `paragraph ${index} `.repeat(Math.ceil(payload.bodyChars / 14));
          const text = `## Step ${index}\n\n${filler.slice(0, payload.bodyChars)}\n\n- bullet a\n- bullet b\n`;
          const stamp = new Date().toISOString();
          const runId = `perf-seed-${index}`;
          await hooks.emitSessionEvent({
            type: "sessionUpdated",
            sessionRef,
            timestamp: stamp,
            runId,
            snapshot: snapshot("running", stamp, text.slice(0, 80), runId),
          });
          await hooks.emitSessionEvent({
            type: "assistantDelta",
            sessionRef,
            timestamp: stamp,
            runId,
            text,
          });
          const completedAt = new Date().toISOString();
          await hooks.emitSessionEvent({
            type: "runCompleted",
            sessionRef,
            timestamp: completedAt,
            runId,
            snapshot: snapshot("idle", completedAt, text.slice(0, 80), runId),
          });
        }
      } else {
        const runId = `perf-stream-${Date.now()}`;
        const startedAt = new Date().toISOString();
        await hooks.emitSessionEvent({
          type: "sessionUpdated",
          sessionRef,
          timestamp: startedAt,
          runId,
          snapshot: snapshot("running", startedAt, "streaming", runId),
        });
        for (let index = 0; index < payload.deltaCount; index += 1) {
          const at = new Date().toISOString();
          await hooks.emitSessionEvent({
            type: "assistantDelta",
            sessionRef,
            timestamp: at,
            runId,
            text: `tok${index} `,
          });
          await hooks.emitSessionEvent({
            type: "sessionUpdated",
            sessionRef,
            timestamp: at,
            runId,
            snapshot: snapshot("running", at, `tok${index}`, runId),
          });
        }
      }
      job.wallMs = Date.now() - started;
    } catch (error) {
      job.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
    } finally {
      job.done = true;
    }
  })();
  return true;
}

async function scenarioTerminal(opts, chromeArgs) {
  return withApp(opts, { testMode: undefined, chromeArgs }, async (launched, dirs) => {
    await createMeasuredSession(launched.page, dirs.workspacePath, "perf-terminal");
    const page = launched.page;
    const workbench = page.getByTestId("workbench");
    if (!(await workbench.isVisible().catch(() => false))) {
      await page.getByTestId("toggle-side-panel").click();
    }
    const tab = workbench.getByRole("tab", { name: "Terminal", exact: true });
    if ((await tab.count()) === 0) {
      const chooser = page.getByTestId("workbench-chooser");
      if (!(await chooser.isVisible().catch(() => false))) {
        await page.getByTestId("workbench-add-tab").click();
      }
      await chooser.getByRole("button", { name: "Terminal", exact: true }).click();
    } else {
      await tab.click();
    }
    const terminal = page.getByTestId("integrated-terminal");
    await terminal.waitFor({ state: "visible", timeout: 20_000 });
    await terminal.locator(".xterm").click();
    await page.waitForFunction(
      () => /[$%#]/.test(document.querySelector(".xterm-rows")?.textContent ?? ""),
      null,
      { timeout: 20_000, polling: 200 },
    );
    const sample = startTreeSampler(launched.rootPid, {
      sampleMs: WORK_SAMPLE_MS,
      pssEveryMs: WORK_PSS_MS,
    });
    const started = Date.now();
    let stats;
    try {
      await page.keyboard.type(opts.terminalCommand);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        ({ needle, command }) => {
          const text = document.querySelector(".xterm-rows")?.textContent ?? "";
          // The typed command contains the final number. Treat it as done only
          // after that command has scrolled out of the viewport.
          return text.includes(needle) && !text.includes(command);
        },
        { needle: opts.terminalExpect, command: opts.terminalCommand },
        { timeout: 300_000, polling: 500 },
      );
    } finally {
      stats = sample.stop();
    }
    if (stats.error) throw new Error(stats.error);
    return publicSample(stats, {
      command: opts.terminalCommand,
      expectText: opts.terminalExpect,
      wallMsUntilVisible: Date.now() - started,
      visibleConfirmed: true,
      pssHeadlineKiB: stats.pssMaxKiB,
    });
  });
}

function startGatedServer(tokens, tokenMs) {
  const held = [];
  let released = false;
  let finished = 0;
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id: "bench",
      object: "chat.completion.chunk",
      created: 0,
      model: "stream",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const stream = (response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    response.write(chunk({ role: "assistant", content: "" }));
    let sent = 0;
    const timer = setInterval(() => {
      if (response.destroyed) {
        clearInterval(timer);
        return;
      }
      if (sent < tokens) {
        response.write(chunk({ content: `word${sent} ` }));
        sent += 1;
        return;
      }
      clearInterval(timer);
      response.write(chunk({}, "stop"));
      response.end("data: [DONE]\n\n");
      finished += 1;
    }, tokenMs);
  };
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (released) stream(response);
      else held.push(response);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        waiting: () => held.length,
        finished: () => finished,
        release: () => {
          released = true;
          for (const response of held.splice(0)) stream(response);
        },
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function loadSessionManager() {
  // Package exports are import-only, so resolve the ESM entry instead of require().
  const imported = await import("@earendil-works/pi-coding-agent");
  const SessionManager = imported.SessionManager ?? imported.default?.SessionManager;
  if (typeof SessionManager?.create !== "function") {
    throw new Error("SessionManager.create is not exported by @earendil-works/pi-coding-agent");
  }
  return SessionManager;
}

async function seedParentSession(agentDir, workspacePath, lines) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const SessionManager = await loadSessionManager();
    const session = SessionManager.create(workspacePath);
    let timestamp = Date.now();
    const nextStamp = () => {
      timestamp += 1000;
      return timestamp;
    };
    session.appendMessage({
      role: "user",
      content: "Coordinate the workers",
      timestamp: nextStamp(),
    });
    session.appendMessage({
      role: "assistant",
      content: Array.from({ length: lines }, (_, index) => `Planning note ${index}.`).join("\n"),
      timestamp: nextStamp(),
    });
    session.appendSessionInfo("Bench parent");
    return session.getSessionId();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}

async function openAndMeasureParallel(opts, chromeArgs) {
  const server = await startGatedServer(opts.tokens, opts.tokenMs);
  const dirs = await prepareIsolatedDirs();
  let launched;
  try {
    const sessionId = await seedParentSession(dirs.agentDir, dirs.workspacePath, opts.parentLines);
    await writeFile(path.join(dirs.agentDir, "auth.json"), "{}\n");
    await writeFile(
      path.join(dirs.agentDir, "settings.json"),
      `${JSON.stringify(
        {
          defaultProvider: "bench",
          defaultModel: "stream",
          defaultThinkingLevel: "medium",
          enabledModels: ["bench/stream"],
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
              models: [{ id: "stream" }],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(dirs.userDataDir, "ui-state.json"),
      `${JSON.stringify(
        {
          version: 19,
          selectedWorkspaceId: dirs.workspacePath,
          selectedSessionId: sessionId,
        },
        null,
        2,
      )}\n`,
    );
    launched = await launchApp({ dirs, testMode: "foreground", chromeArgs });
    const selected = await pollValue(
      async () =>
        launched.page.evaluate(async () => {
          const state = await window.piApp.getState();
          return state.selectedSessionId ?? null;
        }),
      (value) => value === sessionId,
      20_000,
    );
    if (selected !== sessionId) {
      throw new Error(`Parent session ${sessionId} was not selected (got ${selected})`);
    }
    const sessionRef = { workspaceId: dirs.workspacePath, sessionId };
    for (let index = 0; index < opts.children; index += 1) {
      await launched.app.evaluate(
        async (_electron, input) => {
          const hooks = globalThis.__PI_APP_TEST_HOOKS;
          if (!hooks?.runOrchestrationRuntimeTool) {
            throw new Error("Orchestration runtime-tool hook is unavailable");
          }
          return hooks.runOrchestrationRuntimeTool(input);
        },
        {
          toolName: "create_child_thread",
          toolCallId: `bench-child-${index}`,
          sessionRef,
          params: { prompt: `Worker ${index}: write a long report.` },
        },
      );
    }
    await pollValue(
      async () => server.waiting(),
      (waiting) => waiting >= opts.children,
      30_000,
    );
    const sample = startTreeSampler(launched.rootPid, {
      sampleMs: WORK_SAMPLE_MS,
      pssEveryMs: WORK_PSS_MS,
    });
    const started = Date.now();
    let serverWallMs;
    let stats;
    try {
      server.release();
      await pollValue(
        async () => server.finished(),
        (count) => count >= opts.children,
        120_000,
      );
      serverWallMs = Date.now() - started;
    } finally {
      stats = sample.stop();
    }
    const lastWord = `word${opts.tokens - 1}`;
    let uiConfirmed = false;
    let uiError = null;
    try {
      uiConfirmed = await pollValue(
        () =>
          launched.page.evaluate(
            async ({ childCount, needle }) => {
              const state = await window.piApp.getState();
              const children = state.orchestrationChildren ?? [];
              const done = children.filter(
                (child) =>
                  child.status === "complete" &&
                  (child.transcript ?? []).some((message) =>
                    String(message.text ?? "").includes(needle),
                  ),
              );
              return done.length >= childCount;
            },
            { childCount: opts.children, needle: lastWord },
          ),
        (done) => done === true,
        30_000,
      );
    } catch (error) {
      uiError = error instanceof Error ? error.message : String(error);
      uiConfirmed = false;
    }
    if (stats.error) throw new Error(stats.error);
    if (!uiConfirmed) {
      const failure = new Error(uiError ?? "UI did not show every child transcript finish");
      failure.partial = publicSample(stats, {
        children: opts.children,
        tokensPerChild: opts.tokens,
        tokenMs: opts.tokenMs,
        parentLines: opts.parentLines,
        serverWallMs,
        uiConfirmed: false,
        pssHeadlineKiB: stats.pssMaxKiB,
      });
      throw failure;
    }
    return {
      ok: true,
      startupMs: round(launched.startupMs, 1),
      playwrightConnectMs: launched.playwrightConnectMs,
      uiReadySignal: launched.uiReadySignal,
      electron: launched.versions.electron,
      chrome: launched.versions.chrome,
      electronNode: launched.versions.node,
      ...publicSample(stats, {
        children: opts.children,
        tokensPerChild: opts.tokens,
        tokenMs: opts.tokenMs,
        parentLines: opts.parentLines,
        serverWallMs,
        uiConfirmed: true,
        pssHeadlineKiB: stats.pssMaxKiB,
        workload:
          "parallel-children-profile adapted to 3 children, local gated OpenAI-compatible server",
      }),
    };
  } finally {
    if (launched?.app) await closeApp(launched.app).catch(() => undefined);
    await server.close().catch(() => undefined);
    if (!opts.keepUserData) await removeIsolatedDir(dirs.userDataDir).catch(() => undefined);
  }
}

async function pollValue(read, ready, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(200);
  }
  throw new Error(`Timed out waiting (last: ${JSON.stringify(last)})`);
}

function measureRendererBundle() {
  const assetsDir = path.join(rendererDir, "assets");
  if (!existsSync(assetsDir)) {
    throw new Error(`Renderer build output is missing: ${assetsDir}`);
  }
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
  const js = assets.filter((asset) => asset.name.endsWith(".js"));
  const css = assets.filter((asset) => asset.name.endsWith(".css"));
  const entry =
    js.find((asset) => asset.name.startsWith("index-")) ??
    js.slice().sort((a, b) => b.gzipBytes - a.gzipBytes)[0] ??
    null;
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  return {
    ok: true,
    gzipLevel: 9,
    rendererJsBytes: sum(js, "bytes"),
    rendererJsGzipBytes: sum(js, "gzipBytes"),
    rendererCssGzipBytes: sum(css, "gzipBytes"),
    entryJs: entry,
    assets,
    pssHeadlineKiB: null,
  };
}

async function duBytes(filePath) {
  // `du -b` on a directory prints every subdirectory. Files use `du -b`;
  // directory totals use `du -sb` so the number is the whole tree.
  const directory = statSync(filePath).isDirectory();
  const { stdout } = await execFileAsync("du", directory ? ["-sb", filePath] : ["-b", filePath], {
    encoding: "utf8",
  });
  const line = stdout.trim().split("\n").at(-1) ?? "";
  const bytes = Number(line.trim().split(/\s+/)[0]);
  if (!Number.isFinite(bytes)) throw new Error(`du failed for ${filePath}: ${stdout}`);
  return bytes;
}

async function duHuman(filePath) {
  const { stdout } = await execFileAsync("du", ["-sh", filePath], { encoding: "utf8" });
  return stdout.trim().split(/\s+/)[0] ?? null;
}

function newestMatch(directory, predicate) {
  const matches = readdirSync(directory)
    .filter(predicate)
    .map((name) => {
      const full = path.join(directory, name);
      return { name, full, mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0] ?? null;
}

async function scenarioPackage() {
  const result = await runInherit(
    "pnpm",
    ["--filter", "@pi-gui/desktop", "package:linux"],
    repoRoot,
  );
  if (result.code !== 0) {
    const error = new Error(
      `package:linux exited ${result.code}. ${result.stderrTail || result.stdoutTail}`,
    );
    throw error;
  }
  if (!existsSync(releaseDir)) throw new Error(`Release directory is missing: ${releaseDir}`);
  const appImage = newestMatch(releaseDir, (name) => name.endsWith(".AppImage"));
  const deb = newestMatch(releaseDir, (name) => name.endsWith(".deb"));
  const unpackedName = ["linux-unpacked"].find((name) => existsSync(path.join(releaseDir, name)));
  const unpacked = unpackedName ? path.join(releaseDir, unpackedName) : null;
  if (!appImage && !deb && !unpacked) {
    throw new Error(`package:linux produced no AppImage, deb, or unpacked dir in ${releaseDir}`);
  }
  const appImageBytes = appImage ? await duBytes(appImage.full) : null;
  const debBytes = deb ? await duBytes(deb.full) : null;
  const unpackedDuBytes = unpacked ? await duBytes(unpacked) : null;
  return {
    ok: true,
    command: "pnpm --filter @pi-gui/desktop package:linux",
    appImageBytes,
    debBytes,
    unpackedDuBytes,
    appImage: appImage
      ? { path: path.relative(repoRoot, appImage.full), bytes: appImageBytes }
      : null,
    deb: deb ? { path: path.relative(repoRoot, deb.full), bytes: debBytes } : null,
    unpacked: unpacked
      ? {
          path: path.relative(repoRoot, unpacked),
          duBytes: unpackedDuBytes,
          duHuman: await duHuman(unpacked),
        }
      : null,
  };
}

function runInherit(command, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const keep = (current, chunk) => {
      const next = current + chunk.toString();
      return next.length > 12_000 ? next.slice(-12_000) : next;
    };
    child.stdout.on("data", (chunk) => {
      process.stderr.write(chunk);
      stdout = keep(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      stderr = keep(stderr, chunk);
    });
    child.on("error", (error) => {
      resolve({ code: 1, stdoutTail: stdout, stderrTail: error.message });
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdoutTail: stdout, stderrTail: stderr });
    });
  });
}

async function ensureBuild(opts) {
  const mainJs = path.join(desktopDir, "out", "main", "main.js");
  if (opts.skipBuild) {
    if (!existsSync(mainJs)) throw new Error(`--skip-build set but ${mainJs} is missing`);
    return "skipped";
  }
  if (existsSync(mainJs) && opts.scenario !== "bundle") return "reused";
  process.stderr.write("Building @pi-gui/desktop before measurement.\n");
  const result = await runInherit("pnpm", ["--filter", "@pi-gui/desktop", "build"], repoRoot);
  if (result.code !== 0) throw new Error("Desktop build failed");
  return "built";
}

function runsFor(scenario, opts) {
  if (scenario === "bundle" || scenario === "package") return opts.runs ?? 1;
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
  idle: [
    "startupMs",
    "pssHeadlineKiB",
    "pssMaxKiB",
    "cpuPercentOfOneCore",
    "cpuPercentOfMachine",
    "voluntaryCtxtSwitches",
    "voluntaryPerSec",
    "samplerBusyPercentOfOneCore",
    "harnessCpuPercentOfOneCore",
  ],
  streaming: [
    "startupMs",
    "seedWallMs",
    "streamWallMs",
    "pssHeadlineKiB",
    "pssMaxKiB",
    "cpuPercentOfOneCore",
    "voluntaryCtxtSwitches",
    "samplerBusyPercentOfOneCore",
  ],
  terminal: [
    "startupMs",
    "wallMsUntilVisible",
    "pssHeadlineKiB",
    "pssMaxKiB",
    "cpuPercentOfOneCore",
    "voluntaryCtxtSwitches",
    "samplerBusyPercentOfOneCore",
  ],
  parallel: [
    "startupMs",
    "serverWallMs",
    "pssHeadlineKiB",
    "pssMaxKiB",
    "cpuPercentOfOneCore",
    "voluntaryCtxtSwitches",
    "samplerBusyPercentOfOneCore",
  ],
  bundle: ["rendererJsGzipBytes", "rendererJsBytes", "rendererCssGzipBytes"],
  package: ["appImageBytes", "debBytes", "unpackedDuBytes"],
};

function round(value, digits) {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function printHuman(report) {
  const line = (label, summary, suffix = "") => {
    if (!summary || summary.median === null || summary.median === undefined) return;
    process.stderr.write(`${label}: median ${summary.median}${suffix} (n=${summary.n})\n`);
  };
  process.stderr.write(`\n${report.scenario}: ${report.okRuns}/${report.results.length} runs ok\n`);
  line("  startup ms", report.summary.startupMs);
  line("  PSS KiB", report.summary.pssHeadlineKiB);
  line("  CPU % of one core", report.summary.cpuPercentOfOneCore);
  line("  stream ms", report.summary.streamWallMs);
  line("  terminal ms", report.summary.wallMsUntilVisible);
  line("  parallel server ms", report.summary.serverWallMs);
  line("  renderer js gzip bytes", report.summary.rendererJsGzipBytes);
  line("  AppImage bytes", report.summary.appImageBytes);
  line("  deb bytes", report.summary.debBytes);
  line("  unpacked du -sb", report.summary.unpackedDuBytes);
  const busy = report.summary.samplerBusyPercentOfOneCore;
  if (busy?.max !== null && busy?.max !== undefined && busy.max >= 0.2) {
    process.stderr.write(
      `  warning: sampler busy time reached ${busy.max}% of one core (budget is < 0.2)\n`,
    );
  }
}

async function measureScenario(scenario, opts, chromeArgs) {
  const runs = runsFor(scenario, opts);
  const results = [];
  if (scenario === "bundle") {
    for (let index = 0; index < runs; index += 1) {
      if (index === 0) await ensureBuild({ ...opts, scenario: "bundle" });
      results.push({ index, ...measureRendererBundle() });
    }
  } else if (scenario === "package") {
    for (let index = 0; index < runs; index += 1) {
      process.stderr.write(`package run ${index + 1}/${runs}\n`);
      try {
        results.push({ index, ...(await scenarioPackage()) });
      } catch (error) {
        results.push({
          index,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } else {
    for (let index = 0; index < runs; index += 1) {
      process.stderr.write(`${scenario} run ${index + 1}/${runs}\n`);
      try {
        const result = await runRuntime(scenario, opts, chromeArgs);
        if (result.samplerBusyPercentOfOneCore >= 0.2) {
          process.stderr.write(
            `  sampler busy ${result.samplerBusyPercentOfOneCore}% of one core\n`,
          );
        }
        results.push({ index, ...result });
      } catch (error) {
        const partial = error?.partial;
        results.push({
          index,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          stderrTail: error?.stderrTail,
          ...(partial ?? {}),
        });
      }
    }
  }
  const summary = summarize(results, SUMMARY_KEYS[scenario] ?? []);
  const versionRun = results.find((run) => run.electron);
  const report = {
    harness: "scripts/perf/measure-app.mjs",
    scenario,
    measuredAt: new Date().toISOString(),
    machine: {
      ...machineInfo(),
      ...(versionRun
        ? {
            electron: versionRun.electron,
            chrome: versionRun.chrome,
            electronNode: versionRun.electronNode,
          }
        : {}),
    },
    launch:
      scenario === "bundle" || scenario === "package"
        ? null
        : {
            chromeArgs,
            testMode: scenario === "streaming" || scenario === "parallel" ? "foreground" : null,
            userDataEnv: "PI_APP_USER_DATA_DIR",
            agentDirEnv: "PI_CODING_AGENT_DIR",
            isolated: true,
            sampling:
              scenario === "idle"
                ? { sampleMs: IDLE_SAMPLE_MS, pssEveryMs: IDLE_PSS_MS, cdpDuringWindow: 0 }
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

async function runRuntime(scenario, opts, chromeArgs) {
  if (scenario === "idle") return scenarioIdle(opts, chromeArgs);
  if (scenario === "streaming") return scenarioStreaming(opts, chromeArgs);
  if (scenario === "terminal") return scenarioTerminal(opts, chromeArgs);
  if (scenario === "parallel") return openAndMeasureParallel(opts, chromeArgs);
  throw new Error(`No runtime for ${scenario}`);
}

function relaunchUnderXvfb(scenario) {
  if (scenario === "bundle" || scenario === "package") return null;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return null;
  if (process.env.PI_PERF_XVFB_CHILD === "1") {
    throw new Error("xvfb-run started the harness but DISPLAY is still unset");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "xvfb-run",
      ["-a", "--server-args=-screen 0 1480x980x24", process.execPath, ...process.argv.slice(1)],
      {
        stdio: "inherit",
        env: { ...process.env, PI_PERF_XVFB_CHILD: "1" },
      },
    );
    child.once("error", (error) => {
      reject(
        new Error(`Could not start xvfb-run (${error.message}). Install xvfb or set DISPLAY.`),
      );
    });
    child.once("exit", (code) => {
      process.exit(code ?? 1);
      resolve();
    });
  });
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
  const xvfb = relaunchUnderXvfb(opts.scenario);
  if (xvfb) {
    await xvfb;
    return;
  }
  if (opts.scenario !== "package") await ensureBuild(opts);
  let chromeArgs = null;
  if (!["bundle", "package", "all"].includes(opts.scenario)) {
    chromeArgs = chromeArgsFor(opts);
    const probed = await probeSandbox(opts, chromeArgs);
    chromeArgs = probed.chromeArgs;
    process.stderr.write(`Launch args: ${chromeArgs.join(" ") || "(none)"} (${probed.probe})\n`);
  }
  let document;
  if (opts.scenario === "all") {
    const order = ["idle", "streaming", "terminal", "parallel", "bundle", "package"];
    const scenarios = {};
    for (const scenario of order) {
      let args = chromeArgs;
      if (!args && !["bundle", "package"].includes(scenario)) {
        args = chromeArgsFor(opts);
        const probed = await probeSandbox(opts, args);
        args = probed.chromeArgs;
        chromeArgs = args;
      }
      scenarios[scenario] = await measureScenario(scenario, opts, args);
    }
    document = {
      harness: "scripts/perf/measure-app.mjs",
      scenario: "all",
      measuredAt: new Date().toISOString(),
      machine: machineInfo(),
      scenarios,
    };
  } else {
    document = await measureScenario(opts.scenario, opts, chromeArgs);
  }
  const json = `${JSON.stringify(document, null, 2)}\n`;
  if (opts.out) {
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(opts.out, json);
    process.stderr.write(`Wrote ${opts.out}\n`);
  }
  process.stdout.write(json);
  const failed =
    opts.scenario === "all"
      ? Object.values(document.scenarios).some((report) => report.okRuns < 1)
      : document.okRuns < 1;
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  if (error?.stderrTail?.length) {
    process.stderr.write(`${error.stderrTail.slice(-20).join("\n")}\n`);
  }
  process.exit(1);
});
