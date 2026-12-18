import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { JsonRpcClientError, connect, startPiCoreServer } from "../dist/index.js";
import type { PiCoreClient, PiCoreServer } from "../dist/index.js";
import type { DesktopAppState } from "../dist/contracts/desktop-state.js";
import type {
  ExtensionViewCatalogChange,
  ExtensionViewDocumentResult,
  ExtensionViewMessage,
  ExtensionViewOpenFile,
} from "../dist/contracts/extension-views.js";
import { SCHEDULED_TASK_INTERVIEW_PROMPT } from "../dist/contracts/scheduled-tasks.js";
import { startScriptedOpenAiServer } from "../../../apps/desktop/tests/helpers/scripted-openai-server.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-core-linux-task07-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function launchServer(
  dataDir: string,
  socketPath: string,
  agentDir: string,
  openExternal?: (url: string) => Promise<void>,
): Promise<{ readonly server: PiCoreServer; readonly client: PiCoreClient }> {
  const server = await startPiCoreServer({
    socketPath,
    dataDir,
    agentDir,
    ...(openExternal ? { openExternal } : {}),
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

async function seedScriptedAgent(agentDir: string, baseUrl: string): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, "auth.json"), "{}\n");
  await writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "local",
      defaultModel: "scripted-model",
      defaultThinkingLevel: "off",
      enabledModels: ["local/scripted-model"],
      cacheWarming: "off",
      extensions: [],
    }),
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl,
          api: "openai-completions",
          apiKey: "test-key",
          models: [
            {
              id: "scripted-model",
              name: "Scripted Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
  );
}

async function waitForAsync<T>(
  probe: () => Promise<T | undefined | false>,
  description: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function waitFor<T>(
  probe: () => T | undefined | false,
  description: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function schedulerTimer(server: PiCoreServer): NodeJS.Timeout | undefined {
  return (
    server.store as unknown as {
      readonly scheduledTaskTimer?: NodeJS.Timeout;
    }
  ).scheduledTaskTimer;
}

async function expectRpcError(promise: Promise<unknown>, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(
      error instanceof JsonRpcClientError,
      `expected JsonRpcClientError, got ${String(error)}`,
    );
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

await test("scheduled task operations go over the socket and arm timers only while active", async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, "data");
    const agentDir = path.join(dir, "agent");
    const workspaceDir = path.join(dir, "workspace");
    await Promise.all(
      [dataDir, agentDir, workspaceDir].map((entry) => mkdir(entry, { recursive: true })),
    );
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ extensions: [], cacheWarming: "off" }),
    );
    const socketPath = path.join(dir, "pi-core.sock");
    const { server, client } = await launchServer(dataDir, socketPath, agentDir);
    try {
      const added = await client.addWorkspace(workspaceDir);
      const workspaceId = added.selectedWorkspaceId;
      assert.ok(workspaceId);
      assert.equal(schedulerTimer(server), undefined);

      const firstRunAt = new Date(Date.now() + 60_000).toISOString();
      let state = await client.createScheduledTask({
        title: "Daily check",
        instruction: "Check the repository status",
        schedule: { kind: "once", at: firstRunAt },
        target: { kind: "new-thread", workspaceId },
      });
      assert.equal(state.scheduledTasks.length, 1);
      const task = state.scheduledTasks[0]!;
      assert.equal(task.status, "active");
      assert.equal(task.nextRunAt, firstRunAt);
      assert.ok(schedulerTimer(server));

      const listed = (await client.request("pi-gui:state-request")) as DesktopAppState;
      assert.ok(listed.scheduledTasks.some((entry) => entry.id === task.id));

      state = await client.updateScheduledTask(task.id, { status: "paused" });
      assert.equal(state.scheduledTasks[0]?.status, "paused");
      assert.equal(state.scheduledTasks[0]?.nextRunAt, undefined);
      assert.equal(schedulerTimer(server), undefined);

      const nextRunAt = new Date(Date.now() + 120_000).toISOString();
      state = await client.updateScheduledTask(task.id, {
        status: "active",
        schedule: { kind: "once", at: nextRunAt },
      });
      assert.equal(state.scheduledTasks[0]?.status, "active");
      assert.equal(state.scheduledTasks[0]?.nextRunAt, nextRunAt);
      assert.ok(schedulerTimer(server));

      state = await client.deleteScheduledTask(task.id);
      assert.equal(state.scheduledTasks.length, 0);
      assert.equal(schedulerTimer(server), undefined);

      state = await client.beginScheduledTaskInterview();
      assert.equal(state.composerDraft, SCHEDULED_TASK_INTERVIEW_PROMPT);
      assert.equal(state.scheduledTasks.length, 0);
      assert.equal(schedulerTimer(server), undefined);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

await test("child-thread orchestration requests work over the socket", async () => {
  const scripted = await startScriptedOpenAiServer((request) => {
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    return {
      text: lastUser?.content?.includes("Follow up") ? "Follow-up complete" : "Child initial reply",
    };
  });
  try {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const agentDir = path.join(dir, "agent");
      const workspaceDir = path.join(dir, "workspace");
      await Promise.all(
        [dataDir, agentDir, workspaceDir].map((entry) => mkdir(entry, { recursive: true })),
      );
      await seedScriptedAgent(agentDir, scripted.baseUrl);
      const socketPath = path.join(dir, "pi-core.sock");
      const { server, client } = await launchServer(dataDir, socketPath, agentDir);
      try {
        const added = await client.addWorkspace(workspaceDir);
        const workspaceId = added.selectedWorkspaceId;
        const started = await client.startThread({
          rootWorkspaceId: workspaceId,
          environment: "local",
        });
        const parentSessionId = started.selectedSessionId;
        assert.ok(parentSessionId);
        await client.request("sendPrompt", {
          workspaceId,
          sessionId: parentSessionId,
          text: "Initial parent question",
        });
        await waitFor(
          () =>
            scripted.requests.some((request) =>
              request.messages.some((message) =>
                message.content.includes("Initial parent question"),
              ),
            ),
          "parent model request",
        );
        await waitFor(() => {
          const parent = server.store
            .snapshot()
            .workspaces.find((workspace) => workspace.id === workspaceId)
            ?.sessions.find((session) => session.id === parentSessionId);
          return parent?.status === "idle" && parent.preview.includes("Child initial reply");
        }, "parent run to settle");

        const forked = await client.forkThread({
          sourceWorkspaceId: workspaceId,
          sourceSessionId: parentSessionId,
          rootWorkspaceId: workspaceId,
          environment: "local",
          sourceMessageIndex: 0,
          position: "at",
        });
        assert.ok(forked.selectedSessionId);
        assert.notEqual(forked.selectedSessionId, parentSessionId);
        assert.equal(forked.lastError, undefined);

        const parentRef = { workspaceId, sessionId: parentSessionId };
        const childResult = await server.store.createChildThreadToolResult(parentRef, {
          prompt: "Inspect the repository",
          toolCallId: "task07-child-1",
        });
        const details = (childResult as { readonly details?: { readonly childThreadId?: string } })
          .details;
        const childThreadId = details?.childThreadId;
        assert.ok(childThreadId);
        await waitFor(() => {
          const child = server.store
            .snapshot()
            .orchestrationChildren.find((entry) => entry.id === childThreadId);
          return child?.status === "complete" && child.supervisionLoop?.gate === "wake";
        }, "child run to settle");

        let state = await client.setChildSupervisionLoop({
          childThreadId,
          gate: "stop",
        });
        let child = state.orchestrationChildren.find((entry) => entry.id === childThreadId);
        assert.ok(child);
        assert.equal(child.supervisionLoop?.gate, "stop");
        assert.equal(child.supervisionLoop?.status, "stopped");

        state = await client.setChildSupervisionLoop({
          childThreadId,
          gate: "continue",
        });
        child = state.orchestrationChildren.find((entry) => entry.id === childThreadId);
        assert.ok(child);
        assert.equal(child.supervisionLoop?.gate, "continue");
        assert.equal(child.supervisionLoop?.status, "monitoring");
        assert.ok(child.supervisionLoop?.nextRunAt);

        state = await client.sendChildThreadFollowUp({
          childThreadId,
          text: "Follow up on the repository",
        });
        child = state.orchestrationChildren.find((entry) => entry.id === childThreadId);
        assert.ok(child);
        await waitFor(
          () =>
            scripted.requests.some((request) =>
              request.messages.some((message) =>
                message.content.includes("Follow up on the repository"),
              ),
            ),
          "child follow-up model request",
        );
        await waitFor(() => {
          const current = server.store
            .snapshot()
            .orchestrationChildren.find((entry) => entry.id === childThreadId);
          return (
            current?.status === "complete" &&
            /completed|review/i.test(current.supervisionLoop?.reason ?? "")
          );
        }, "child follow-up to settle");
      } finally {
        await client.close();
        await server.close();
      }
    });
  } finally {
    await scripted.close();
  }
});

await test("desktop extension views expose catalog, documents, assets, chord messages, actions and events", async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, "data");
    const agentDir = path.join(dir, "agent");
    const workspaceDir = path.join(dir, "workspace");
    await Promise.all(
      [dataDir, agentDir, workspaceDir].map((entry) => mkdir(entry, { recursive: true })),
    );
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await writeFile(
      path.join(workspaceDir, "src", "example.ts"),
      "export const one = 1;\nexport const two = 2;\n",
    );

    const testRunsExtension = path.join(
      repoRoot,
      "examples",
      "desktop-extensions",
      "test-runs",
      "index.ts",
    );
    await mkdir(path.join(agentDir), { recursive: true });
    await writeFile(path.join(agentDir, "models.json"), JSON.stringify({ providers: {} }));

    const fixtureDir = path.join(dir, "escape-check-extension");
    await mkdir(path.join(fixtureDir, "dist"), { recursive: true });
    await symlink(
      path.join(repoRoot, "node_modules"),
      path.join(fixtureDir, "node_modules"),
      "dir",
    );
    await writeFile(
      path.join(fixtureDir, "package.json"),
      JSON.stringify({ name: "escape-check-extension", private: true, type: "module" }),
    );
    await writeFile(
      path.join(fixtureDir, "index.ts"),
      `import { defineFacet } from "@earendil-works/chord";
import { registerDesktopView } from "@pi-gui/extension-ui";

export default function escapeCheck(pi: any): void {
  registerDesktopView(pi, {
    id: "escape-check",
    title: "Escape Check",
    source: import.meta.url,
    frontend: new URL("./dist/desktop.js", import.meta.url),
    backend: () => defineFacet({ id: "test.escape-check.backend", setup() {} }),
  });
}
`,
    );
    await writeFile(
      path.join(fixtureDir, "dist", "desktop.js"),
      "export function mount() { return () => {}; }\n",
    );
    const secretPath = path.join(dir, "secret.js");
    await writeFile(secretPath, "export const secret = 'do not serve';\n");
    await symlink(secretPath, path.join(fixtureDir, "dist", "escape.js"));

    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: [testRunsExtension, path.join(fixtureDir, "index.ts")],
        cacheWarming: "off",
      }),
    );

    const socketPath = path.join(dir, "pi-core.sock");
    const openedLinks: string[] = [];
    const { server, client } = await launchServer(dataDir, socketPath, agentDir, async (url) => {
      openedLinks.push(url);
    });
    const catalogEvents: ExtensionViewCatalogChange[] = [];
    const viewMessages: ExtensionViewMessage[] = [];
    const openFiles: ExtensionViewOpenFile[] = [];
    const extensionUiUpdates: { readonly sessionKey: string; readonly revision: number }[] = [];
    const offCatalog = client.onExtensionViewCatalogChanged((event) => catalogEvents.push(event));
    const offMessages = client.onExtensionViewMessage((event) => viewMessages.push(event));
    const offOpenFile = client.onExtensionViewOpenFile((event) => openFiles.push(event));
    const offExtensionUi = client.onExtensionUiChanged((update) => extensionUiUpdates.push(update));
    try {
      const added = await client.addWorkspace(workspaceDir);
      const workspaceId = added.selectedWorkspaceId;
      const sessionState = (await client.request("pi-gui:create-session", {
        workspaceId,
      })) as DesktopAppState;
      const sessionId = sessionState.selectedSessionId;
      const target = { workspaceId, sessionId };

      const readyViews = await waitForAsync(async () => {
        const listed = await client.listExtensionViews(target);
        return listed.some((view) => view.id === "test-runs" && view.state === "ready") &&
          listed.some((view) => view.id === "escape-check" && view.state === "ready")
          ? listed
          : undefined;
      }, "extension views to become ready");
      const catalog = await waitFor(
        () =>
          catalogEvents.find(
            (event) =>
              event.target.workspaceId === workspaceId &&
              event.target.sessionId === sessionId &&
              event.views.some((view) => view.id === "test-runs" && view.state === "ready") &&
              event.views.some((view) => view.id === "escape-check" && view.state === "ready"),
          ),
        "extension catalog event",
      );
      assert.ok(catalog.views.length >= 2);

      const siblingState = (await client.request("pi-gui:create-session", {
        workspaceId,
        title: "Sibling thread",
      })) as DesktopAppState;
      const siblingSessionId = siblingState.selectedSessionId;
      assert.notEqual(siblingSessionId, sessionId);
      await client.request("pi-gui:select-session", { target });

      const testRuns = readyViews.find((view) => view.id === "test-runs");
      assert.ok(testRuns);
      const escapeCheck = readyViews.find((view) => view.id === "escape-check");
      assert.ok(escapeCheck);

      const opened = await client.openExtensionView({
        target,
        extensionId: testRuns.extensionId,
        viewId: testRuns.id,
      });
      assert.ok(opened.connectionId);
      assert.ok(opened.frameUrl.startsWith("pi-extension://"));

      const document = (await client.getExtensionViewDocument(
        opened.connectionId,
      )) as ExtensionViewDocumentResult;
      assert.equal(document.connectionId, opened.connectionId);
      assert.equal(document.frameUrl, opened.frameUrl);
      assert.equal(document.mimeType, "text/html; charset=utf-8");
      assert.ok(document.content.includes("<!doctype html>"));
      assert.ok(document.content.includes("script-src 'nonce-"));
      assert.ok(document.content.includes("connect-src 'none'"));

      const asset = await client.getExtensionViewAsset(opened.connectionId, "desktop.js");
      assert.equal(asset.connectionId, opened.connectionId);
      assert.equal(asset.path, "desktop.js");
      assert.equal(asset.mimeType, "text/javascript; charset=utf-8");
      assert.ok(asset.content.length > 0);
      assert.equal(Buffer.from(asset.bytes, "base64").toString("utf8"), asset.content);

      for (const badPath of [
        "../package.json",
        "%2e%2e/package.json",
        "..%5cpackage.json",
        "/etc/passwd",
        "desktop.js%00",
      ]) {
        await expectRpcError(client.getExtensionViewAsset(opened.connectionId, badPath));
      }

      const escapeOpened = await client.openExtensionView({
        target,
        extensionId: escapeCheck.extensionId,
        viewId: escapeCheck.id,
      });
      const fixtureAsset = await client.getExtensionViewAsset(
        escapeOpened.connectionId,
        "desktop.js",
      );
      assert.match(fixtureAsset.content, /export function mount/);
      await expectRpcError(
        client.getExtensionViewAsset(escapeOpened.connectionId, "escape.js"),
        /outside/i,
      );
      await client.closeExtensionView(escapeOpened.connectionId);

      await client.sendExtensionViewMessage({
        connectionId: opened.connectionId,
        message: {
          type: "request",
          requestId: "task07-start",
          call: {
            serviceId: "pi-gui.example.test-runs.v1",
            member: "start",
            args: [{ suiteId: "passing", requestId: "task07-run" }],
          },
        },
      });
      const resultMessage = await waitFor(
        () =>
          viewMessages.find(
            (event) =>
              event.connectionId === opened.connectionId &&
              event.message.type === "result" &&
              event.message.requestId === "task07-start",
          ),
        "chord result event",
      );
      assert.equal(resultMessage.message.type, "result");
      if (resultMessage.message.type === "result") {
        assert.equal(resultMessage.message.ok, true);
      }

      await client.runExtensionAction({
        target,
        action: { type: "composer", label: "Ask", text: "Review this change" },
      });

      await client.sendExtensionViewMessage({
        connectionId: opened.connectionId,
        message: {
          type: "host-action",
          requestId: "task07-host-action",
          action: { type: "openFile", path: "src/example.ts", line: 2 },
        },
      });
      await waitFor(
        () =>
          viewMessages.find(
            (event) =>
              event.connectionId === opened.connectionId &&
              event.message.type === "host-action-result" &&
              event.message.requestId === "task07-host-action",
          ),
        "host action result event",
      );
      const openedFile = await waitFor(
        () => openFiles.find((event) => event.path === "src/example.ts"),
        "extension view open-file event",
      );
      assert.equal(openedFile.line, 2);

      interface HostActionResult {
        readonly type: string;
        readonly requestId?: string;
        readonly ok?: boolean;
        readonly error?: string;
      }
      const sendHostAction = async (
        requestId: string,
        action: unknown,
      ): Promise<HostActionResult> => {
        await client.sendExtensionViewMessage({
          connectionId: opened.connectionId,
          message: { type: "host-action", requestId, action },
        });
        const event = await waitFor(
          () =>
            viewMessages.find(
              (message) =>
                message.connectionId === opened.connectionId &&
                message.message.type === "host-action-result" &&
                message.message.requestId === requestId,
            ),
          `host action ${requestId}`,
        );
        const result = event.message as HostActionResult;
        assert.equal(result.type, "host-action-result");
        return result;
      };

      const openLinkResult = await sendHostAction("task07-open-url", {
        type: "openUrl",
        url: "https://github.com/example/repo/pull/42",
      });
      assert.equal(openLinkResult.ok, true);
      assert.deepEqual(openedLinks, ["https://github.com/example/repo/pull/42"]);
      const plainLinkResult = await sendHostAction("task07-open-plain-url", {
        type: "openUrl",
        url: "http://example.com/",
      });
      assert.equal(plainLinkResult.ok, false);
      assert.match(plainLinkResult.error ?? "", /only open https links/);
      assert.deepEqual(openedLinks, ["https://github.com/example/repo/pull/42"]);

      const openThreadResult = await sendHostAction("task07-open-thread", {
        type: "openThread",
        sessionId: siblingSessionId,
      });
      assert.equal(openThreadResult.ok, true);
      await waitForAsync(async () => {
        const state = await server.store.getState();
        return state.selectedSessionId === siblingSessionId;
      }, "openThread to select the sibling session");
      await client.request("pi-gui:select-session", { target });
      await waitForAsync(async () => {
        const state = await server.store.getState();
        return state.selectedSessionId === sessionId;
      }, "return to the extension task");

      const prepareDraftResult = await sendHostAction("task07-prepare-draft", {
        type: "prepareTaskDraft",
        title: "Prepared extension draft",
        prompt: "Inspect the extension findings.",
        files: [{ path: "src/example.ts", line: 1 }],
      });
      assert.equal(prepareDraftResult.ok, true);
      const preparedState = await waitForAsync(async () => {
        const state = await server.store.getState();
        return state.selectedSessionId !== sessionId &&
          state.composerDraft === "Inspect the extension findings.\n\nFiles:\n- src/example.ts:1"
          ? state
          : undefined;
      }, "prepareTaskDraft to create and seed a task");
      const preparedTitle = preparedState.workspaces
        .flatMap((workspace) => workspace.sessions)
        .find((session) => session.id === preparedState.selectedSessionId)?.title;
      assert.equal(preparedTitle, "Prepared extension draft");

      await server.store.emitTestSessionEvent({
        type: "hostUiRequest",
        sessionRef: target,
        timestamp: new Date().toISOString(),
        request: {
          kind: "status",
          requestId: "task07-status",
          key: "task07",
          text: "Working",
        },
      });
      await waitFor(
        () =>
          extensionUiUpdates.find((update) => update.sessionKey === `${workspaceId}:${sessionId}`),
        "extension ui changed event",
      );

      await client.closeExtensionView(opened.connectionId);
      await expectRpcError(
        client.sendExtensionViewMessage({
          connectionId: opened.connectionId,
          message: {
            type: "request",
            requestId: "after-close",
            call: {
              serviceId: "pi-gui.example.test-runs.v1",
              member: "start",
              args: [{ suiteId: "passing", requestId: "after-close-run" }],
            },
          },
        }),
      );
    } finally {
      offCatalog();
      offMessages();
      offOpenFile();
      offExtensionUi();
      await client.close();
      await server.close();
    }
  });
});
