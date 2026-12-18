import type { DesktopHostAction } from "@pi-gui/extension-ui/browser";
import type { SessionRef } from "@pi-gui/session-driver";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { DesktopAppState, WorkspaceRecord } from "../../contracts/desktop-state.js";
import type { ExtensionViewOpenFile } from "../../contracts/extension-views.js";
import { resolveExistingWorkspacePath } from "../files/workspace-paths.js";
import { runExtensionAction, type AppOperationHost } from "./app-operations.js";
import type { DesktopExtensionConnectionContext } from "./extension-view-owner.js";

/** Host operations the extension-view action runner needs, injected by Electron or Tauri. */
export interface ExtensionViewHostActionHost {
  /** Revalidates connection ownership and that the view's task is still selected. */
  readonly requireCurrentTask: () => void;
  readonly workspacePath: (workspaceId: string) => string | undefined;
  readonly workspaces: () => readonly WorkspaceRecord[];
  readonly openExternal: (url: string) => Promise<void>;
  readonly selectThread: (resolve: () => SessionRef) => Promise<void>;
  readonly runStateAction: (action: () => Promise<DesktopAppState>) => Promise<DesktopAppState>;
  readonly createSession: (input: {
    readonly workspaceId: string;
    readonly title: string;
  }) => Promise<DesktopAppState>;
  readonly updateComposerDraft: (target: SessionRef, draft: string) => Promise<DesktopAppState>;
  readonly openFile: (event: ExtensionViewOpenFile) => void;
}

/** Checks and runs one host action for an extension view scoped to its connection/task. */
export async function performExtensionViewHostAction(
  host: ExtensionViewHostActionHost,
  context: DesktopExtensionConnectionContext & { readonly action: DesktopHostAction },
): Promise<void> {
  host.requireCurrentTask();
  const { action } = context;
  if (action.type === "openUrl" || action.type === "openThread") {
    // Links and threads run through the same checked operations as card buttons.
    const operationHost: AppOperationHost = {
      workspacePath: host.workspacePath,
      openExternal: host.openExternal,
      runExtensionCommand: () => Promise.reject(new Error("Views can't run commands")),
      workspaces: host.workspaces,
      selectThread: host.selectThread,
    };
    await runExtensionAction(
      operationHost,
      context.target,
      action.type === "openUrl"
        ? { type: "url", url: action.url }
        : { type: "openThread", sessionId: action.sessionId },
    );
    return;
  }
  const workspacePath = host.workspacePath(context.target.workspaceId);
  if (!workspacePath) throw new Error("The task checkout is unavailable");
  const existingFile = async (requestedPath: string) => {
    const filePath = await resolveExistingWorkspacePath(workspacePath, requestedPath);
    if (!(await stat(filePath)).isFile()) throw new Error("The selected path is not a file");
    // Keep both open-file and draft attachments relative to the canonical checkout.
    return path.relative(await realpath(workspacePath), filePath);
  };
  if (action.type === "openFile") {
    const relativePath = await existingFile(action.path);
    host.requireCurrentTask();
    host.openFile({
      target: context.target,
      path: relativePath,
      ...(action.line === undefined ? {} : { line: action.line }),
      ...(action.column === undefined ? {} : { column: action.column }),
    });
    return;
  }
  const files = await Promise.all(
    (action.files ?? []).map(async (file) => {
      const relativePath = await existingFile(file.path);
      return {
        path: relativePath,
        line: file.line,
      };
    }),
  );
  host.requireCurrentTask();
  await host.runStateAction(async () => {
    // The host's action queue may have advanced while this action was waiting.
    host.requireCurrentTask();
    const state = await host.createSession({
      workspaceId: context.target.workspaceId,
      title: action.title,
    });
    if (state.lastError) throw new Error(state.lastError);
    const draftTarget = {
      workspaceId: state.selectedWorkspaceId,
      sessionId: state.selectedSessionId,
    };
    const contextText = files.length
      ? "\n\nFiles:\n" +
        files.map((file) => `- ${file.path}${file.line ? `:${file.line}` : ""}`).join("\n")
      : "";
    return host.updateComposerDraft(draftTarget, action.prompt + contextText);
  });
}
