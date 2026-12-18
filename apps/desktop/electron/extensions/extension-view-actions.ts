import { webContents, type BrowserWindow } from "electron";
import type { DesktopHostAction } from "@pi-gui/extension-ui/browser";
import { desktopIpc } from "../../contracts/ipc";
import type { DesktopAppStore } from "../application/app-store";
import {
  performExtensionViewHostAction as performHostAction,
  type ExtensionViewHostActionHost,
} from "@pi-gui/pi-core/domain/extensions/extension-view-actions";
import type {
  DesktopExtensionViewOwner,
  DesktopExtensionConnectionContext,
} from "@pi-gui/pi-core/domain/extensions/extension-view-owner";
import type { WindowOwner } from "../windows/window-owner";

/** Adapts Electron windows/webContents to the pi-core extension-view host interface. */
export async function performExtensionViewHostAction(
  owners: {
    readonly store: DesktopAppStore;
    readonly windows: WindowOwner;
    readonly views: DesktopExtensionViewOwner;
    readonly openExternal: (url: string) => Promise<void>;
    /** Saves the window's debounced composer draft; it must not run inside the window's queue. */
    readonly saveComposerDraft: (window: BrowserWindow) => Promise<void>;
  },
  context: DesktopExtensionConnectionContext & { readonly action: DesktopHostAction },
): Promise<void> {
  const contents = webContents.fromId(context.senderId);
  if (!contents || contents.isDestroyed()) throw new Error("The requesting window is closed");
  const window = owners.windows.windowForSender(contents);
  const requireCurrentTask = () => {
    owners.views.getConnectionContext(context.connectionId, context.senderId);
    const view = owners.windows.viewForWindow(window);
    if (
      view.activeView !== "threads" ||
      view.selectedWorkspaceId !== context.target.workspaceId ||
      view.selectedSessionId !== context.target.sessionId
    ) {
      throw new Error("Return to the extension's task to use this action");
    }
  };
  const host: ExtensionViewHostActionHost = {
    requireCurrentTask,
    workspacePath: (workspaceId) => owners.store.getWorkspacePath(workspaceId),
    workspaces: () => owners.store.getWorkspaceRecords(),
    openExternal: owners.openExternal,
    selectThread: async (resolve) => {
      // Selecting the thread closes this view, so the view's call settles once the thread is
      // found. The switch starts after that result has gone out: `setImmediate` runs only once
      // the awaits that send it have unwound.
      setImmediate(() => {
        // The switch drops the composer's debounced draft, so save it first.
        void owners
          .saveComposerDraft(window)
          .then(() =>
            owners.windows.runStateAction(window, async () => {
              try {
                requireCurrentTask();
              } catch {
                // The user already left the view's task; there is nothing to switch from.
                return owners.store.getState();
              }
              try {
                return await owners.store.selectSession(resolve());
              } catch (error) {
                // The thread went away meanwhile: say so in the app, since the view is told ok.
                return owners.store.withError(error);
              }
            }),
          )
          .catch((error: unknown) => console.error("[extension-view] open thread failed", error));
      });
    },
    runStateAction: (action) => owners.windows.runStateAction(window, action),
    createSession: (input) => owners.store.createSession(input),
    updateComposerDraft: (target, draft) => owners.store.updateComposerDraft(target, draft),
    openFile: (event) => {
      contents.send(desktopIpc.extensionViewOpenFile, event);
    },
  };
  await performHostAction(host, context);
}
