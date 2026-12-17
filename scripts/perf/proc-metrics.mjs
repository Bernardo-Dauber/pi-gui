import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";

/**
 * Pure /proc parsers and the process-tree sampler used by the Linux perf harness.
 * PSS comes only from smaps_rollup (or smaps). Missing data stays null.
 */

let cachedClkTck;

export function clkTck() {
  if (cachedClkTck) return cachedClkTck;
  const raw = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim();
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Unreadable CLK_TCK from getconf: ${raw}`);
  }
  cachedClkTck = value;
  return value;
}

export function parseProcStat(text) {
  const trimmed = text.trim();
  const open = trimmed.indexOf("(");
  const close = trimmed.lastIndexOf(")");
  if (open <= 0 || close < open) return null;
  const pid = Number(trimmed.slice(0, open).trim());
  const comm = trimmed.slice(open + 1, close);
  const rest = trimmed
    .slice(close + 1)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  // Fields after comm: state, ppid, pgrp, ..., utime (14), stime (15), starttime (22).
  if (!Number.isInteger(pid) || rest.length < 20) return null;
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const starttime = Number(rest[19]);
  const ppid = Number(rest[1]);
  if (![utime, stime, starttime, ppid].every((value) => Number.isFinite(value))) return null;
  return {
    pid,
    comm,
    state: rest[0],
    ppid,
    pgrp: Number(rest[2]),
    utime,
    stime,
    starttime,
  };
}

/** Sum of exact `Pss:` lines. Ignores `Pss_Anon` and the other Pss_* breakdowns. */
export function sumSmapsPssKb(text) {
  let total = 0;
  let found = false;
  for (const line of text.split("\n")) {
    const match = /^Pss:\s+(\d+)\s+kB\s*$/.exec(line);
    if (!match) continue;
    found = true;
    total += Number(match[1]);
  }
  return found ? total : null;
}

export function parseStatusCounters(text) {
  const read = (name) => {
    const match = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text);
    return match ? Number(match[1]) : null;
  };
  const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);
  return {
    voluntaryCtxt: read("voluntary_ctxt_switches"),
    nonvoluntaryCtxt: read("nonvoluntary_ctxt_switches"),
    rssKb: rssMatch ? Number(rssMatch[1]) : null,
  };
}

export function readUptimeSeconds() {
  const raw = readFileSync("/proc/uptime", "utf8").trim().split(/\s+/)[0];
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error("Unreadable /proc/uptime");
  return value;
}

/** Wall-clock ms when a process started, from its starttime tick and /proc/uptime. */
export function processStartWallMs({ starttimeTicks, hz, uptimeSeconds, nowMs }) {
  const ageSeconds = uptimeSeconds - starttimeTicks / hz;
  return nowMs - ageSeconds * 1000;
}

export function cpuPercentOfOneCore({ cpuTicks, hz, wallMs }) {
  if (!Number.isFinite(cpuTicks) || !Number.isFinite(hz) || hz <= 0 || wallMs <= 0) return null;
  return (cpuTicks / hz / (wallMs / 1000)) * 100;
}

export function median(values) {
  const nums = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Tick/counter delta across a process set.
 * The first sample only records baselines (startup time is not part of the window).
 * A pid that appears later contributes the counter value it already has.
 */
export function accumulateCounter(previous, processes, readValue, isFirstSample) {
  const next = new Map();
  let delta = 0;
  for (const process of processes) {
    const value = readValue(process);
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    next.set(process.pid, value);
    if (isFirstSample) continue;
    const prior = previous.get(process.pid);
    delta += prior === undefined ? value : Math.max(0, value - prior);
  }
  return { next, delta };
}

export function aggregatePss(readings) {
  const known = readings.filter((reading) => typeof reading.pssKb === "number");
  const missing = readings
    .filter((reading) => typeof reading.pssKb !== "number")
    .map((reading) => ({ pid: reading.pid, error: reading.error ?? "Pss unavailable" }));
  const partial = known.reduce((sum, reading) => sum + reading.pssKb, 0);
  const complete = readings.length > 0 && missing.length === 0;
  return {
    pssKb: complete ? partial : null,
    pssKbPartial: !complete && known.length > 0 ? partial : null,
    complete,
    missing,
  };
}

function readPss(pid) {
  const rollupPath = `/proc/${pid}/smaps_rollup`;
  try {
    const pssKb = sumSmapsPssKb(readFileSync(rollupPath, "utf8"));
    if (pssKb === null) {
      return { pssKb: null, pssSource: null, pssError: "smaps_rollup had no Pss line" };
    }
    return { pssKb, pssSource: "smaps_rollup", pssError: null };
  } catch (rollupError) {
    try {
      const pssKb = sumSmapsPssKb(readFileSync(`/proc/${pid}/smaps`, "utf8"));
      if (pssKb === null) {
        return { pssKb: null, pssSource: null, pssError: "smaps had no Pss line" };
      }
      return { pssKb, pssSource: "smaps", pssError: null };
    } catch (smapsError) {
      const rollupCode = rollupError?.code ?? "unreadable";
      const smapsCode = smapsError?.code ?? "unreadable";
      return {
        pssKb: null,
        pssSource: null,
        pssError: `smaps_rollup ${rollupCode}; smaps ${smapsCode}`,
      };
    }
  }
}

function readOneProcess(pid, includePss) {
  let statText;
  try {
    statText = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const stat = parseProcStat(statText);
  if (!stat) return null;
  let status = { voluntaryCtxt: null, nonvoluntaryCtxt: null, rssKb: null };
  try {
    status = parseStatusCounters(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    // The process can exit between stat and status.
  }
  const pss = includePss ? readPss(pid) : { pssKb: null, pssSource: null, pssError: "not sampled" };
  return { ...stat, ...status, ...pss };
}

export function listPids() {
  const pids = [];
  for (const entry of readdirSync("/proc")) {
    if (/^\d+$/.test(entry)) pids.push(Number(entry));
  }
  return pids;
}

export function descendantPids(rootPid, ppidByPid) {
  const children = new Map();
  for (const [pid, ppid] of ppidByPid) {
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const ordered = [];
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    ordered.push(pid);
    const kids = children.get(pid);
    if (kids) {
      for (const child of kids) stack.push(child);
    }
  }
  return ordered;
}

/**
 * Full descendant tree of rootPid, including the root.
 * Returns null when the root is already gone.
 */
export function readProcessTree(rootPid, includePss = true) {
  const ppidByPid = new Map();
  const pgrpByPid = new Map();
  for (const pid of listPids()) {
    const stat = readStat(pid);
    if (!stat) continue;
    ppidByPid.set(pid, stat.ppid);
    pgrpByPid.set(pid, stat.pgrp);
  }
  if (!ppidByPid.has(rootPid)) return null;
  const ids = new Set(descendantPids(rootPid, ppidByPid));
  // Chromium sometimes reparents a helper onto init while leaving it in the
  // app's process group. Include that group only when it is not the harness
  // group, so a shared shell group cannot pull the sampler into the total.
  const rootGroup = pgrpByPid.get(rootPid);
  const harnessGroup = pgrpByPid.get(process.pid);
  if (rootGroup && harnessGroup && rootGroup !== harnessGroup) {
    for (const [pid, group] of pgrpByPid) {
      if (group === rootGroup) ids.add(pid);
    }
  }
  if (rootPid !== process.pid) ids.delete(process.pid);
  const processes = [];
  for (const pid of ids) {
    const process = readOneProcess(pid, includePss);
    if (process) processes.push(process);
  }
  return processes.length > 0 ? processes : null;
}

function readStat(pid) {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

export function startTreeSampler(rootPid, options = {}) {
  const sampleMs = options.sampleMs ?? 1000;
  const pssEveryMs = options.pssEveryMs ?? 5000;
  const hz = clkTck();
  const cpuCount = os.availableParallelism?.() ?? os.cpus().length;
  let previousCpu = new Map();
  let previousVoluntary = new Map();
  let previousNonvoluntary = new Map();
  let first = true;
  let cpuTicks = 0;
  let voluntaryCtxt = 0;
  let nonvoluntaryCtxt = 0;
  let samplerBusyMs = 0;
  const processCounts = [];
  let lastProcesses = [];
  const pssSamples = [];
  const sources = new Set();
  let sampleError = null;

  const readSelfTicks = () => {
    const stat = parseProcStat(readFileSync("/proc/self/stat", "utf8"));
    return stat ? stat.utime + stat.stime : 0;
  };
  const harnessTicksStart = readSelfTicks();

  const sample = (includePss) => {
    const started = performance.now();
    const processes = readProcessTree(rootPid, includePss);
    if (!processes) {
      sampleError = `process ${rootPid} exited during sampling`;
      return;
    }
    const cpu = accumulateCounter(
      previousCpu,
      processes,
      (process) => process.utime + process.stime,
      first,
    );
    const voluntary = accumulateCounter(
      previousVoluntary,
      processes,
      (process) => process.voluntaryCtxt,
      first,
    );
    const nonvoluntary = accumulateCounter(
      previousNonvoluntary,
      processes,
      (process) => process.nonvoluntaryCtxt,
      first,
    );
    previousCpu = cpu.next;
    previousVoluntary = voluntary.next;
    previousNonvoluntary = nonvoluntary.next;
    if (!first) {
      cpuTicks += cpu.delta;
      voluntaryCtxt += voluntary.delta;
      nonvoluntaryCtxt += nonvoluntary.delta;
    }
    first = false;
    processCounts.push(processes.length);
    lastProcesses = processes;
    if (includePss) {
      const aggregate = aggregatePss(
        processes.map((process) => ({
          pid: process.pid,
          pssKb: process.pssKb,
          error: process.pssError,
        })),
      );
      pssSamples.push({
        atMs: Date.now(),
        pssKb: aggregate.pssKb,
        pssKbPartial: aggregate.pssKbPartial,
        complete: aggregate.complete,
        missing: aggregate.missing,
        processCount: processes.length,
      });
      for (const process of processes) {
        if (process.pssSource) sources.add(process.pssSource);
      }
    }
    samplerBusyMs += performance.now() - started;
  };

  const wallStart = Date.now();
  sample(true);
  let lastPssAt = performance.now();
  const timer = setInterval(() => {
    if (sampleError) return;
    const now = performance.now();
    const includePss = now - lastPssAt >= pssEveryMs;
    if (includePss) lastPssAt = now;
    try {
      sample(includePss);
    } catch (error) {
      sampleError = error instanceof Error ? error.message : String(error);
    }
  }, sampleMs);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
      if (!sampleError) {
        try {
          sample(true);
        } catch (error) {
          sampleError = error instanceof Error ? error.message : String(error);
        }
      }
      const wallMs = Math.max(1, Date.now() - wallStart);
      const complete = pssSamples.filter((entry) => entry.complete && entry.pssKb !== null);
      const pssValues = complete.map((entry) => entry.pssKb);
      const harnessTicks = Math.max(0, readSelfTicks() - harnessTicksStart);
      const cpuPercent = cpuPercentOfOneCore({ cpuTicks, hz, wallMs });
      return {
        wallMs,
        hz,
        cpuCount,
        cpuTicks,
        cpuSeconds: cpuTicks / hz,
        cpuPercentOfOneCore: cpuPercent,
        cpuPercentOfMachine: cpuPercent === null ? null : cpuPercent / cpuCount,
        voluntaryCtxtSwitches: voluntaryCtxt,
        nonvoluntaryCtxtSwitches: nonvoluntaryCtxt,
        voluntaryPerSec: voluntaryCtxt / (wallMs / 1000),
        pssKiB: median(pssValues),
        pssMinKiB: pssValues.length > 0 ? Math.min(...pssValues) : null,
        pssMaxKiB: pssValues.length > 0 ? Math.max(...pssValues) : null,
        pssSamples: pssSamples.length,
        pssCompleteSamples: complete.length,
        pssIncompleteSamples: pssSamples.length - complete.length,
        pssSources: [...sources],
        processCountMedian: median(processCounts),
        processes: lastProcesses.map((process) => ({
          pid: process.pid,
          ppid: process.ppid,
          comm: process.comm,
          pssKiB: process.pssKb,
          pssSource: process.pssSource,
          rssKiB: process.rssKb,
        })),
        samplerBusyMs,
        samplerBusyPercentOfOneCore: (samplerBusyMs / wallMs) * 100,
        harnessCpuPercentOfOneCore: cpuPercentOfOneCore({
          cpuTicks: harnessTicks,
          hz,
          wallMs,
        }),
        error: sampleError,
      };
    },
  };
}
