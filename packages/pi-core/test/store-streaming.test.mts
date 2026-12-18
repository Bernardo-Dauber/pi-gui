import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { connect, startPiCoreServer, type PiCoreClient, type PiCoreServer } from "../dist/index.js";
import {
  applySelectedTranscriptPatch,
  type DesktopAppState,
  type SelectedTranscriptPatch,
  type SelectedTranscriptRecord,
} from "../dist/contracts/desktop-state.js";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { startScriptedOpenAiServer } from "../../../apps/desktop/tests/helpers/scripted-openai-server.ts";

function recordOf(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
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

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-core-store-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedAgentDir(agentDir: string, baseUrl: string): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, "auth.json"), "{}\n", "utf8");
  await writeFile(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify(
      {
        defaultProvider: "scripted-test",
        defaultModel: "scripted",
        enabledModels: ["scripted-test/scripted"],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    `${JSON.stringify(
      {
        providers: {
          "scripted-test": {
            baseUrl,
            api: "openai-completions",
            apiKey: "unused",
            models: [{ id: "scripted" }],
          },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function launchServer(
  dataDir: string,
  socketPath: string,
  agentDir: string,
  initialWorkspacePaths: readonly string[] = [],
): Promise<{ server: PiCoreServer; client: PiCoreClient }> {
  const server = await startPiCoreServer({
    socketPath,
    dataDir,
    agentDir,
    initialWorkspacePaths,
    env: {
      ...process.env,
      PI_APP_USER_DATA_DIR: dataDir,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });
  const client = await connect(socketPath);
  await client.hello();
  return { server, client };
}

function transcriptText(payload: unknown): string {
  return JSON.stringify(payload);
}

function applyTranscriptPatch(
  previous: SelectedTranscriptRecord | null,
  payload: unknown,
): SelectedTranscriptRecord | null {
  if (payload === null) return null;
  const record = recordOf(payload);
  if ("transcript" in record) return payload as SelectedTranscriptRecord;
  const patch = payload as SelectedTranscriptPatch;
  const base =
    previous ??
    (patch.baseLength === 0
      ? { workspaceId: patch.workspaceId, sessionId: patch.sessionId, transcript: [] }
      : null);
  const next = applySelectedTranscriptPatch(base, patch);
  assert.ok(next, "Transcript patch must apply");
  return next;
}

await test("pi-core Unix socket exposes state, sessions, streaming, and persistence", async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, "data");
    const agentDir = path.join(dir, "agent");
    const workspaceDir = path.join(dir, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    const scripted = await startScriptedOpenAiServer(() => ({ text: "Hello from scripted pi" }));
    await seedAgentDir(agentDir, scripted.baseUrl);
    const socketPath = path.join(dir, "pi-core.sock");

    let { server, client } = await launchServer(dataDir, socketPath, agentDir);
    try {
      const stateEvents: Record<string, unknown>[] = [];
      const transcriptEvents: unknown[] = [];
      const offState = client.onNotification("stateChanged", (params) => {
        stateEvents.push(recordOf(params));
      });
      let currentTranscript: SelectedTranscriptRecord | null = null;
      const offTranscript = client.onNotification("selectedTranscriptChanged", (params) => {
        transcriptEvents.push(params);
        currentTranscript = applyTranscriptPatch(currentTranscript, params);
      });

      const ping = recordOf(await client.request("ping"));
      assert.equal(ping.pong, true);
      const hello = recordOf(await client.request("hello", { protocolVersion: 1 }));
      assert.equal(hello.protocolVersion, 1);

      const added = (await client.request("pi-gui:add-workspace-path", {
        path: workspaceDir,
      })) as DesktopAppState;
      assert.equal(added.workspaces.length, 1);
      const workspaceId = added.workspaces[0]?.id;
      assert.ok(workspaceId);
      assert.equal(added.selectedWorkspaceId, workspaceId);

      const listed = recordOf(await client.request("listWorkspaces"));
      assert.ok(Array.isArray(listed.workspaces));
      assert.equal((listed.workspaces as unknown[]).length, 1);

      const created = (await client.request("createSession", { workspaceId })) as DesktopAppState;
      const sessionId = created.selectedSessionId;
      assert.ok(sessionId);
      const target = { workspaceId, sessionId };

      const transcriptBefore = (await client.request(
        "getTranscript",
        target,
      )) as SelectedTranscriptRecord | null;
      assert.ok(transcriptBefore);
      assert.equal(transcriptBefore.workspaceId, workspaceId);
      assert.equal(transcriptBefore.sessionId, sessionId);

      transcriptEvents.length = 0;
      currentTranscript = null;

      await client.request("sendPrompt", { ...target, text: "Say hello over the socket" });
      await waitFor("assistant reply in selected transcript notification", () =>
        transcriptText(currentTranscript)?.includes("Hello from scripted pi"),
      );
      await waitFor("stateChanged notification after prompt", () => stateEvents.length > 0);

      assert.ok(scripted.requests.length > 0);
      assert.ok(
        scripted.requests.some((request) =>
          request.messages.some(
            (message) =>
              message.role === "user" && message.content.includes("Say hello over the socket"),
          ),
        ),
      );

      const transcript = (await client.request(
        "selectedTranscript",
        target,
      )) as SelectedTranscriptRecord | null;
      assert.ok(transcript);
      const renderedTranscript = JSON.stringify(transcript);
      assert.ok(renderedTranscript.includes("Say hello over the socket"));
      assert.ok(renderedTranscript.includes("Hello from scripted pi"));

      // runtimeByWorkspace is sent when it changes, omitted when unchanged.
      assert.ok(stateEvents.some((event) => "runtimeByWorkspace" in event));
      assert.ok(stateEvents.some((event) => !("runtimeByWorkspace" in event)));

      const uiStatePath = path.join(dataDir, "ui-state.json");
      const persisted = recordOf(JSON.parse(await readFile(uiStatePath, "utf8")));
      assert.equal(persisted.selectedWorkspaceId, workspaceId);
      assert.equal(persisted.selectedSessionId, sessionId);
      assert.ok(JSON.stringify(persisted.composerDraftsBySession ?? {}) !== undefined);

      // Streaming deltas within 50 ms are grouped into one publish and do not write UI state per delta.
      await delay(300);
      const beforeStat = await stat(uiStatePath);
      const beforeStateCount = stateEvents.length;
      const beforeTranscriptCount = transcriptEvents.length;
      const sessionRef = target;
      const deltas = ["one ", "two ", "three ", "four ", "five"];
      for (const text of deltas) {
        const event: SessionDriverEvent = {
          type: "assistantDelta",
          sessionRef,
          timestamp: new Date().toISOString(),
          text,
        };
        await server.store.emitTestSessionEvent(event);
        await delay(5);
      }
      await delay(80);
      const groupedStateCount = stateEvents.length - beforeStateCount;
      const groupedTranscriptCount = transcriptEvents.length - beforeTranscriptCount;
      assert.ok(
        groupedStateCount >= 1 && groupedStateCount < deltas.length,
        `expected grouped state publishes, got ${groupedStateCount}`,
      );
      assert.ok(
        groupedTranscriptCount >= 1 && groupedTranscriptCount < deltas.length,
        `expected grouped transcript publishes, got ${groupedTranscriptCount}`,
      );
      const afterStreamStat = await stat(uiStatePath);
      assert.equal(
        afterStreamStat.mtimeMs,
        beforeStat.mtimeMs,
        "streaming deltas must not write ui-state.json before debounce",
      );

      // The debounce then writes once after streaming settles.
      const persistDeadline = Date.now() + 2000;
      while (Date.now() < persistDeadline) {
        const next = await stat(uiStatePath);
        if (next.mtimeMs !== beforeStat.mtimeMs) break;
        await delay(20);
      }
      assert.notEqual((await stat(uiStatePath)).mtimeMs, beforeStat.mtimeMs);

      // Persisted state survives a server restart using the same data dir.
      offState();
      offTranscript();
      await client.close();
      await server.close();

      ({ server, client } = await launchServer(dataDir, socketPath, agentDir));
      const restored = (await client.request("pi-gui:state-request")) as DesktopAppState;
      assert.equal(restored.workspaces.length, 1);
      assert.equal(restored.workspaces[0]?.id, workspaceId);
      assert.equal(restored.selectedWorkspaceId, workspaceId);
      assert.equal(restored.selectedSessionId, sessionId);
      const restoredTranscript = JSON.stringify(await client.request("selectedTranscript", target));
      assert.ok(restoredTranscript.includes("Hello from scripted pi"));
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await scripted.close();
    }
  });
});
