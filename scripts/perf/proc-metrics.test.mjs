import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  accumulateCounter,
  aggregatePss,
  clkTck,
  cpuPercentOfOneCore,
  descendantPids,
  median,
  parseProcStat,
  parseStatusCounters,
  processStartWallMs,
  readProcessTree,
  readUptimeSeconds,
  sumSmapsPssKb,
} from "./proc-metrics.mjs";

function statLine({ pid, comm, ppid, utime, stime, starttime }) {
  const after = Array.from({ length: 20 }, () => "0");
  after[0] = "S";
  after[1] = String(ppid);
  after[2] = String(pid);
  after[11] = String(utime);
  after[12] = String(stime);
  after[19] = String(starttime);
  return `${pid} (${comm}) ${after.join(" ")}`;
}

test("proc stat keeps comm spaces and parentheses and reads cpu fields", () => {
  const parsed = parseProcStat(
    statLine({
      pid: 42,
      comm: "electron (renderer)",
      ppid: 7,
      utime: 15,
      stime: 4,
      starttime: 900,
    }),
  );
  assert.deepEqual(
    {
      pid: parsed.pid,
      comm: parsed.comm,
      ppid: parsed.ppid,
      utime: parsed.utime,
      stime: parsed.stime,
      starttime: parsed.starttime,
    },
    {
      pid: 42,
      comm: "electron (renderer)",
      ppid: 7,
      utime: 15,
      stime: 4,
      starttime: 900,
    },
  );
  assert.equal(parseProcStat("not a stat"), null);
});

test("Pss ignores Pss_* breakdown lines", () => {
  const text = ["Pss_Anon: 10 kB", "Pss: 25 kB", "Pss_File: 4 kB", "Pss: 5 kB"].join("\n");
  assert.equal(sumSmapsPssKb(text), 30);
  assert.equal(sumSmapsPssKb("Rss: 10 kB\n"), null);
});

test("status counters and an incomplete Pss total stay explicit", () => {
  const status = parseStatusCounters(
    ["voluntary_ctxt_switches:\t11", "nonvoluntary_ctxt_switches:\t2", "VmRSS:\t64 kB"].join("\n"),
  );
  assert.deepEqual(status, { voluntaryCtxt: 11, nonvoluntaryCtxt: 2, rssKb: 64 });
  const partial = aggregatePss([
    { pid: 1, pssKb: 10 },
    { pid: 2, pssKb: null, error: "smaps_rollup ENOENT" },
  ]);
  assert.equal(partial.pssKb, null);
  assert.equal(partial.complete, false);
  assert.equal(partial.pssKbPartial, 10);
  assert.deepEqual(partial.missing, [{ pid: 2, error: "smaps_rollup ENOENT" }]);
  assert.equal(aggregatePss([{ pid: 1, pssKb: 4 }]).pssKb, 4);
});

test("cpu percent is one core, and new pids count only inside the window", () => {
  assert.equal(cpuPercentOfOneCore({ cpuTicks: 100, hz: 100, wallMs: 1000 }), 100);
  assert.equal(cpuPercentOfOneCore({ cpuTicks: 1, hz: 100, wallMs: 10_000 }), 0.1);
  const first = accumulateCounter(new Map(), [{ pid: 1, ticks: 50 }], (row) => row.ticks, true);
  assert.equal(first.delta, 0);
  const second = accumulateCounter(
    first.next,
    [
      { pid: 1, ticks: 55 },
      { pid: 2, ticks: 3 },
    ],
    (row) => row.ticks,
    false,
  );
  assert.equal(second.delta, 8);
});

test("median and descendant walk", () => {
  assert.equal(median([5, 1, 4]), 4);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  const tree = descendantPids(
    1,
    new Map([
      [1, 0],
      [2, 1],
      [3, 1],
      [4, 3],
      [9, 8],
    ]),
  );
  assert.deepEqual(
    tree.sort((a, b) => a - b),
    [1, 2, 3, 4],
  );
});

test("process start from /proc/self agrees with process.uptime", () => {
  if (process.platform !== "linux") return;
  const stat = parseProcStat(readFileSync("/proc/self/stat", "utf8"));
  assert.equal(stat.pid, process.pid);
  const nowMs = Date.now();
  const start = processStartWallMs({
    starttimeTicks: stat.starttime,
    hz: clkTck(),
    uptimeSeconds: readUptimeSeconds(),
    nowMs,
  });
  const expected = nowMs - process.uptime() * 1000;
  assert.ok(Math.abs(start - expected) < 50, `${start} vs ${expected}`);
  const self = readProcessTree(process.pid, true)?.find((entry) => entry.pid === process.pid);
  assert.equal(typeof self?.pssKb, "number");
  assert.ok(self.pssKb > 0);
  assert.ok(self.pssSource === "smaps_rollup" || self.pssSource === "smaps");
});

test("process tree includes a live child and its Pss", async () => {
  if (process.platform !== "linux") return;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const tree = readProcessTree(process.pid, true);
    const found = tree?.find((entry) => entry.pid === child.pid);
    assert.ok(found, `child ${child.pid} missing from tree`);
    assert.equal(typeof found.pssKb, "number");
    assert.ok(found.pssKb > 0);
    assert.ok(found.pssSource === "smaps_rollup" || found.pssSource === "smaps");
  } finally {
    child.kill("SIGKILL");
  }
});
