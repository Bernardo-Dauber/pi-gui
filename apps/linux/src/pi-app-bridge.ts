import {
  createDesktopCommandSubscription,
  desktopIpc,
  type ChangedFilesResult,
  type CustomProviderConfig,
  type CustomProviderProbeInput,
  type CustomProviderProbeResult,
  type DesktopNotificationPermissionStatus,
  type McpServerScope,
  type McpServersSnapshot,
  type NewMcpServerInput,
  type PiDesktopApi,
  type PiDesktopCommand,
  type PiDesktopStateListener,
  type PiDesktopStatePush,
  type PiDesktopSelectedTranscriptListener,
  type TerminalDataEvent,
  type TerminalErrorEvent,
  type TerminalExitEvent,
  type TerminalPanelSnapshot,
  type TerminalSize,
  type WorkspaceFilePreview,
} from "../../desktop/contracts/ipc";
import type {
  ExtensionActionEffect,
  ExtensionActionRequest,
} from "../../desktop/contracts/extension-actions";
import type { ClipboardImageRead } from "../../desktop/contracts/composer-attachments";
import type {
  DesktopExtensionViewInfo,
  ExtensionViewCatalogChange,
  ExtensionViewConnection,
  ExtensionViewMessage,
  ExtensionViewOpenFile,
  OpenExtensionViewInput,
} from "../../desktop/contracts/extension-views";
import type { DesktopEditorList } from "../../desktop/contracts/editors";
import type {
  SaveTaskWorkbenchTemplateInput,
  TaskWorkbenchTemplate,
} from "../../desktop/contracts/workbench";
import type {
  ChangeReviewFileStageInput,
  ChangeReviewFileStageResult,
  GetReviewInput,
  ReviewFileInput,
  ReviewFileResult,
  ReviewResult,
  SetReviewFileReviewedInput,
  SetReviewFileReviewedResult,
  TurnChangesInput,
  TurnChangesResult,
} from "../../desktop/contracts/review";
import type {
  AppView,
  ComposerAttachment,
  CreateSessionInput,
  CreateScheduledTaskInput,
  CreateWorktreeInput,
  DesktopAppState,
  ForkThreadInput,
  ModelSettingsScopeMode,
  NotificationPreferences,
  RemoveWorktreeInput,
  SelectedTranscriptPatch,
  SelectedTranscriptRecord,
  SendChildThreadFollowUpInput,
  SessionExtensionUiUpdate,
  SetChildSupervisionLoopInput,
  StartThreadInput,
  ThemePresetId,
  ThreadGrouping,
  UpdateScheduledTaskInput,
  WorkspaceSessionTarget,
} from "../../desktop/contracts/desktop-state";
import type {
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  SessionRef,
  SessionTreeSnapshot,
} from "@pi-gui/session-driver/types";
import type { HostUiResponse } from "@pi-gui/session-driver";
import type { RuntimeSettingsSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { TauriGlobal, TauriWindowHandle } from "./tauri-global";

const EVENT_FLUSH_PENDING_COMPOSER_DRAFT = desktopIpc.flushPendingComposerDraft;
const EVENT_WINDOW_MAXIMIZED_CHANGED = "pi-gui:window-maximized-changed";

type PayloadListener = (payload: unknown) => void;

interface ChannelEntry {
  readonly listeners: Set<PayloadListener>;
  unlisten?: () => void;
  disposed: boolean;
}

function getTauri(): TauriGlobal | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }
  return window.__TAURI__;
}

function getCurrentTauriWindow(): TauriWindowHandle | undefined {
  try {
    return getTauri()?.window.getCurrentWindow();
  } catch {
    return undefined;
  }
}

function invokeCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const tauri = getTauri();
  if (!tauri) {
    return Promise.reject(new Error(`Tauri IPC is unavailable for command '${command}'.`));
  }
  return tauri.core.invoke<T>(command, args);
}

function rpc<T>(method: string, params?: unknown): Promise<T> {
  return invokeCommand<T>("pi_core_invoke", params === undefined ? { method } : { method, params });
}

function rpcNotify(method: string, params?: unknown): Promise<void> {
  return invokeCommand<void>(
    "pi_core_notify",
    params === undefined ? { method } : { method, params },
  );
}

function createEventHub() {
  const channels = new Map<string, ChannelEntry>();

  const subscribe = <T>(channel: string, listener: (payload: T) => void): (() => void) => {
    let entry = channels.get(channel);
    if (!entry) {
      const created: ChannelEntry = { listeners: new Set(), disposed: false };
      entry = created;
      channels.set(channel, created);
      const tauri = getTauri();
      if (tauri) {
        void tauri.event
          .listen<unknown>(channel, (event) => {
            for (const current of [...created.listeners]) {
              try {
                current(event.payload);
              } catch (error: unknown) {
                console.error(`[piApp] listener failed for '${channel}'`, error);
              }
            }
          })
          .then((unlisten) => {
            if (created.disposed) {
              unlisten();
              return;
            }
            created.unlisten = unlisten;
          })
          .catch((error: unknown) => {
            console.error(`[piApp] could not listen to '${channel}'`, error);
          });
      }
    }
    const wrapped: PayloadListener = (payload) => listener(payload as T);
    entry.listeners.add(wrapped);
    return () => {
      const current = channels.get(channel);
      if (!current) return;
      current.listeners.delete(wrapped);
      if (current.listeners.size === 0) {
        current.disposed = true;
        current.unlisten?.();
        channels.delete(channel);
      }
    };
  };

  return { subscribe };
}

function stubEditorList(): Promise<DesktopEditorList> {
  return Promise.resolve({ editors: [] });
}

function unsupportedClipboardImage(): ClipboardImageRead {
  return {
    ok: false,
    message: "Clipboard image paste is not available in the Linux shell yet.",
  };
}

export function createPiAppBridge(): PiDesktopApi {
  const events = createEventHub();
  const pendingDraftFlushHandlers = new Set<() => Promise<void>>();
  const appCommands = createDesktopCommandSubscription();
  const themeListeners = new Set<(theme: "light" | "dark") => void>();

  let themeMode: "system" | "light" | "dark" = "system";
  const mediaQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : undefined;
  const resolvedTheme = (): "light" | "dark" => {
    if (themeMode !== "system") {
      return themeMode;
    }
    return mediaQuery?.matches ? "dark" : "light";
  };
  const notifyThemeChanged = (): void => {
    const theme = resolvedTheme();
    for (const listener of [...themeListeners]) {
      try {
        listener(theme);
      } catch (error: unknown) {
        console.error("[piApp] theme listener failed", error);
      }
    }
  };
  mediaQuery?.addEventListener("change", () => {
    if (themeMode === "system") notifyThemeChanged();
  });

  const versions: NodeJS.ProcessVersions = {
    http_parser: "",
    node: "",
    v8: "",
    ares: "",
    uv: "",
    zlib: "",
    modules: "",
    openssl: "",
  };
  if (getTauri()) {
    void invokeCommand<{ readonly platform: string; readonly versions: Record<string, string> }>(
      "app_info",
    )
      .then((info) => {
        for (const [key, value] of Object.entries(info.versions)) {
          versions[key] = value;
        }
      })
      .catch((error: unknown) => {
        console.error("[piApp] app_info failed", error);
      });
  }

  events.subscribe<number>(EVENT_FLUSH_PENDING_COMPOSER_DRAFT, (requestId) => {
    // Always acknowledge, even with no handler, so main never waits out its bound needlessly.
    void Promise.allSettled([...pendingDraftFlushHandlers].map((handler) => handler()))
      .then(() => invokeCommand("pending_composer_draft_flushed", { requestId }))
      .catch((error: unknown) => {
        console.error("[piApp] pending draft flush acknowledgement failed", error);
      });
  });
  events.subscribe<PiDesktopCommand>(desktopIpc.appCommand, (command) => {
    appCommands.deliver(command);
  });

  const api: PiDesktopApi = {
    platform: "linux",
    drawsWindowControls: true,
    versions,
    ping: async () => {
      const result = await rpc<{ readonly pong?: boolean }>(desktopIpc.ping);
      return result?.pong ? "pi desktop ready" : "pi desktop unavailable";
    },
    getState: () => rpc<DesktopAppState>(desktopIpc.stateRequest),
    getTaskWorkbenchTemplate: (target: SessionRef) =>
      rpc<TaskWorkbenchTemplate | null>(desktopIpc.getTaskWorkbenchTemplate, { target }),
    saveTaskWorkbenchTemplate: async (input: SaveTaskWorkbenchTemplateInput) => {
      await rpc<unknown>(desktopIpc.saveTaskWorkbenchTemplate, input);
    },
    onStateChanged: (listener: PiDesktopStateListener) =>
      events.subscribe<PiDesktopStatePush>(desktopIpc.stateChanged, listener),
    getSelectedTranscript: () =>
      rpc<SelectedTranscriptRecord | null>(desktopIpc.selectedTranscriptRequest),
    onSelectedTranscriptChanged: (listener: PiDesktopSelectedTranscriptListener) =>
      events.subscribe<SelectedTranscriptRecord | SelectedTranscriptPatch | null>(
        desktopIpc.selectedTranscriptChanged,
        listener,
      ),
    resendSelectedTranscript: () => {
      void rpcNotify(desktopIpc.selectedTranscriptResend).catch((error: unknown) => {
        console.error("[piApp] selected transcript resend failed", error);
      });
    },
    onExtensionUiChanged: (listener: (update: SessionExtensionUiUpdate) => void) =>
      events.subscribe<SessionExtensionUiUpdate>(desktopIpc.extensionUiChanged, listener),
    onCommand: (listener: (command: PiDesktopCommand) => void) => appCommands.subscribe(listener),
    onWorkspacePicked: (listener: (workspaceId: string) => void) =>
      events.subscribe<string>(desktopIpc.workspacePicked, listener),
    onClipboardImagePasted: (listener: (result: ClipboardImageRead) => void) =>
      events.subscribe<ClipboardImageRead>(desktopIpc.clipboardImagePasted, listener),
    getPathForFile: (file: File) => {
      const candidate = file as File & { readonly path?: unknown };
      return typeof candidate.path === "string" ? candidate.path : "";
    },
    addWorkspacePath: (path: string) => rpc<DesktopAppState>(desktopIpc.addWorkspacePath, { path }),
    pickWorkspace: () => rpc<DesktopAppState>(desktopIpc.stateRequest),
    selectWorkspace: (workspaceId: string) =>
      rpc<DesktopAppState>(desktopIpc.selectWorkspace, { workspaceId }),
    renameWorkspace: (workspaceId: string, displayName: string) =>
      rpc<DesktopAppState>(desktopIpc.renameWorkspace, { workspaceId, displayName }),
    removeWorkspace: (workspaceId: string) =>
      rpc<DesktopAppState>(desktopIpc.removeWorkspace, { workspaceId }),
    reorderWorkspaces: (workspaceOrder: readonly string[]) =>
      rpc<DesktopAppState>(desktopIpc.reorderWorkspaces, { order: workspaceOrder }),
    reorderPinnedSessions: (pinnedSessionOrder: readonly string[]) =>
      rpc<DesktopAppState>(desktopIpc.reorderPinnedSessions, { order: pinnedSessionOrder }),
    openWorkspaceInFinder: async () => {},
    listEditors: () => stubEditorList(),
    setPreferredEditor: () => stubEditorList(),
    openWorkspaceInEditor: () => stubEditorList(),
    createWorktree: (input: CreateWorktreeInput) =>
      rpc<DesktopAppState>(desktopIpc.createWorktree, { input }),
    removeWorktree: (input: RemoveWorktreeInput) =>
      rpc<DesktopAppState>(desktopIpc.removeWorktree, { input }),
    openSkillInFinder: async () => {},
    openExtensionInFinder: async () => {},
    syncCurrentWorkspace: () => rpc<DesktopAppState>(desktopIpc.syncCurrentWorkspace),
    selectSession: (target: WorkspaceSessionTarget) =>
      rpc<DesktopAppState>(desktopIpc.selectSession, { target }),
    renameSession: (target: WorkspaceSessionTarget, title: string) =>
      rpc<DesktopAppState>(desktopIpc.renameSession, { target, title }),
    archiveSession: (target: WorkspaceSessionTarget) =>
      rpc<DesktopAppState>(desktopIpc.archiveSession, { target }),
    unarchiveSession: (target: WorkspaceSessionTarget) =>
      rpc<DesktopAppState>(desktopIpc.unarchiveSession, { target }),
    markSessionRead: (target: WorkspaceSessionTarget) =>
      rpc<DesktopAppState>(desktopIpc.markSessionRead, { target }),
    setSessionPinned: (target: WorkspaceSessionTarget, pinned: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setSessionPinned, { target, pinned }),
    createSession: (input: CreateSessionInput) =>
      rpc<DesktopAppState>(desktopIpc.createSession, input),
    startThread: (input: StartThreadInput) => rpc<DesktopAppState>(desktopIpc.startThread, input),
    forkThread: (input: ForkThreadInput) => rpc<DesktopAppState>(desktopIpc.forkThread, input),
    sendChildThreadFollowUp: (input: SendChildThreadFollowUpInput) =>
      rpc<DesktopAppState>(desktopIpc.sendChildThreadFollowUp, { input }),
    setChildSupervisionLoop: (input: SetChildSupervisionLoopInput) =>
      rpc<DesktopAppState>(desktopIpc.setChildSupervisionLoop, { input }),
    createScheduledTask: (input: CreateScheduledTaskInput) =>
      rpc<DesktopAppState>(desktopIpc.createScheduledTask, { input }),
    updateScheduledTask: (id: string, patch: UpdateScheduledTaskInput) =>
      rpc<DesktopAppState>(desktopIpc.updateScheduledTask, { id, patch }),
    deleteScheduledTask: (id: string) =>
      rpc<DesktopAppState>(desktopIpc.deleteScheduledTask, { id }),
    beginScheduledTaskInterview: () => rpc<DesktopAppState>(desktopIpc.beginScheduledTaskInterview),
    cancelCurrentRun: () => rpc<DesktopAppState>(desktopIpc.cancelCurrentRun),
    setActiveView: (view: AppView) => rpc<DesktopAppState>(desktopIpc.setActiveView, { view }),
    setSidebarCollapsed: (collapsed: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setSidebarCollapsed, { collapsed }),
    setThreadGrouping: (grouping: ThreadGrouping) =>
      rpc<DesktopAppState>(desktopIpc.setThreadGrouping, { grouping }),
    setWorkspaceCollapsed: (workspaceId: string, collapsed: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setWorkspaceCollapsed, { workspaceId, collapsed }),
    refreshRuntime: (workspaceId?: string) =>
      rpc<DesktopAppState>(
        desktopIpc.refreshRuntime,
        workspaceId === undefined ? undefined : { workspaceId },
      ),
    setModelSettingsScopeMode: (mode: ModelSettingsScopeMode) =>
      rpc<DesktopAppState>(desktopIpc.setModelSettingsScopeMode, { mode }),
    setDefaultModel: (workspaceId: string, provider: string, modelId: string) =>
      rpc<DesktopAppState>(desktopIpc.setDefaultModel, { workspaceId, provider, modelId }),
    setDefaultThinkingLevel: (
      workspaceId: string,
      thinkingLevel: RuntimeSettingsSnapshot["defaultThinkingLevel"],
    ) =>
      rpc<DesktopAppState>(desktopIpc.setDefaultThinkingLevel, {
        workspaceId,
        thinkingLevel,
      }),
    setSessionModel: (workspaceId: string, sessionId: string, provider: string, modelId: string) =>
      rpc<DesktopAppState>(desktopIpc.setSessionModel, {
        target: { workspaceId, sessionId },
        provider,
        modelId,
      }),
    setSessionThinkingLevel: (
      workspaceId: string,
      sessionId: string,
      thinkingLevel: NonNullable<RuntimeSettingsSnapshot["defaultThinkingLevel"]>,
    ) =>
      rpc<DesktopAppState>(desktopIpc.setSessionThinkingLevel, {
        target: { workspaceId, sessionId },
        thinkingLevel,
      }),
    loginProvider: () => rpc<DesktopAppState>(desktopIpc.stateRequest),
    logoutProvider: (workspaceId: string, providerId: string) =>
      rpc<DesktopAppState>(desktopIpc.logoutProvider, { workspaceId, providerId }),
    setProviderApiKey: (workspaceId: string, providerId: string, apiKey: string) =>
      rpc<DesktopAppState>(desktopIpc.setProviderApiKey, {
        workspaceId,
        providerId,
        apiKey,
      }),
    listCustomProviders: () => rpc<readonly CustomProviderConfig[]>(desktopIpc.listCustomProviders),
    setCustomProvider: (workspaceId: string, config: CustomProviderConfig) =>
      rpc<DesktopAppState>(desktopIpc.setCustomProvider, { workspaceId, config }),
    deleteCustomProvider: (workspaceId: string, providerId: string) =>
      rpc<DesktopAppState>(desktopIpc.deleteCustomProvider, { workspaceId, providerId }),
    probeCustomProviderModels: (
      _input: CustomProviderProbeInput,
    ): Promise<CustomProviderProbeResult> =>
      Promise.resolve({
        ok: false,
        error: "Custom provider model probing is not available in the Linux shell yet.",
      }),
    setEnableSkillCommands: (workspaceId: string, enabled: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setEnableSkillCommands, { workspaceId, enabled }),
    setScopedModelPatterns: (workspaceId: string, patterns: readonly string[]) =>
      rpc<DesktopAppState>(desktopIpc.setScopedModelPatterns, { workspaceId, patterns }),
    setSkillEnabled: (workspaceId: string, filePath: string, enabled: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setSkillEnabled, { workspaceId, filePath, enabled }),
    setExtensionEnabled: (workspaceId: string, filePath: string, enabled: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setExtensionEnabled, { workspaceId, filePath, enabled }),
    listMcpServers: (workspaceId: string) =>
      rpc<McpServersSnapshot>(desktopIpc.listMcpServers, { workspaceId }),
    addMcpServer: (workspaceId: string, server: NewMcpServerInput) =>
      rpc<DesktopAppState>(desktopIpc.addMcpServer, { workspaceId, server }),
    removeMcpServer: (workspaceId: string, name: string) =>
      rpc<DesktopAppState>(desktopIpc.removeMcpServer, { workspaceId, name }),
    setMcpServerEnabled: (
      workspaceId: string,
      scope: McpServerScope,
      name: string,
      enabled: boolean,
    ) =>
      rpc<DesktopAppState>(desktopIpc.setMcpServerEnabled, {
        workspaceId,
        scope,
        name,
        enabled,
      }),
    setCodemodeAlwaysOn: (workspaceId: string, alwaysOn: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setCodemodeAlwaysOn, { workspaceId, alwaysOn }),
    respondToHostUiRequest: (workspaceId: string, sessionId: string, response: HostUiResponse) =>
      rpc<DesktopAppState>(desktopIpc.respondToHostUiRequest, {
        workspaceId,
        sessionId,
        response,
      }),
    setNotificationPreferences: (preferences: Partial<NotificationPreferences>) =>
      rpc<DesktopAppState>(desktopIpc.setNotificationPreferences, { preferences }),
    setIntegratedTerminalShell: (shell: string) =>
      rpc<DesktopAppState>(desktopIpc.setIntegratedTerminalShell, { shellPath: shell }),
    setEnableTransparency: (enabled: boolean) =>
      rpc<DesktopAppState>(desktopIpc.setEnableTransparency, { enabled }),
    setThemePresetId: (presetId: ThemePresetId) =>
      rpc<DesktopAppState>("setThemePresetId", { presetId }),
    ensureTerminalPanel: (
      workspaceId: string,
      terminalScopeId: string,
      size?: Partial<TerminalSize>,
    ) =>
      rpc<TerminalPanelSnapshot>(desktopIpc.terminalEnsurePanel, {
        workspaceId,
        terminalScopeId,
        ...(size === undefined ? {} : { size }),
      }),
    createTerminalSession: (
      workspaceId: string,
      terminalScopeId: string,
      size?: Partial<TerminalSize>,
    ) =>
      rpc<TerminalPanelSnapshot>(desktopIpc.terminalCreateSession, {
        workspaceId,
        terminalScopeId,
        ...(size === undefined ? {} : { size }),
      }),
    setActiveTerminalSession: (workspaceId: string, terminalScopeId: string, terminalId: string) =>
      rpc<TerminalPanelSnapshot>(desktopIpc.terminalSetActiveSession, {
        workspaceId,
        terminalScopeId,
        terminalId,
      }),
    writeTerminal: async (terminalId: string, data: string) => {
      await rpc<unknown>(desktopIpc.terminalWrite, { terminalId, data });
    },
    resizeTerminal: async (terminalId: string, size: TerminalSize) => {
      await rpc<unknown>(desktopIpc.terminalResize, { terminalId, size });
    },
    restartTerminalSession: (terminalId: string, size?: Partial<TerminalSize>) =>
      rpc<TerminalPanelSnapshot>(desktopIpc.terminalRestartSession, {
        terminalId,
        ...(size === undefined ? {} : { size }),
      }),
    closeTerminalSession: (terminalId: string) =>
      rpc<TerminalPanelSnapshot | null>(desktopIpc.terminalCloseSession, { terminalId }),
    setTerminalTitle: async (terminalId: string, title: string) => {
      await rpc<unknown>(desktopIpc.terminalSetTitle, { terminalId, title });
    },
    setTerminalFocused: async (focused: boolean) => {
      await rpcNotify(desktopIpc.terminalSetFocused, { focused });
    },
    setSidePanelFocused: async () => {},
    onTerminalData: (listener: (event: TerminalDataEvent) => void) =>
      events.subscribe<TerminalDataEvent>(desktopIpc.terminalData, listener),
    onTerminalExit: (listener: (event: TerminalExitEvent) => void) =>
      events.subscribe<TerminalExitEvent>(desktopIpc.terminalExit, listener),
    onTerminalError: (listener: (event: TerminalErrorEvent) => void) =>
      events.subscribe<TerminalErrorEvent>(desktopIpc.terminalError, listener),
    getNotificationPermissionStatus: (): Promise<DesktopNotificationPermissionStatus> =>
      Promise.resolve("unsupported"),
    requestNotificationPermission: (): Promise<DesktopNotificationPermissionStatus> =>
      Promise.resolve("unsupported"),
    openSystemNotificationSettings: async () => {},
    onNotificationPermissionStatusChanged: (
      callback: (status: DesktopNotificationPermissionStatus) => void,
    ) =>
      events.subscribe<DesktopNotificationPermissionStatus>(
        desktopIpc.notificationPermissionStatusChanged,
        callback,
      ),
    pickComposerAttachments: () => rpc<DesktopAppState>(desktopIpc.stateRequest),
    readClipboardImage: () => unsupportedClipboardImage(),
    addComposerAttachments: (attachments: readonly ComposerAttachment[]) =>
      rpc<DesktopAppState>(desktopIpc.addComposerAttachments, { attachments }),
    removeComposerAttachment: (attachmentId: string) =>
      rpc<DesktopAppState>(desktopIpc.removeComposerAttachment, { attachmentId }),
    editQueuedComposerMessage: (messageId: string, currentDraft?: string) =>
      rpc<DesktopAppState>(desktopIpc.editQueuedComposerMessage, {
        messageId,
        ...(currentDraft === undefined ? {} : { currentDraft }),
      }),
    cancelQueuedComposerEdit: () => rpc<DesktopAppState>(desktopIpc.cancelQueuedComposerEdit),
    removeQueuedComposerMessage: (messageId: string) =>
      rpc<DesktopAppState>(desktopIpc.removeQueuedComposerMessage, { messageId }),
    steerQueuedComposerMessage: (messageId: string) =>
      rpc<DesktopAppState>(desktopIpc.steerQueuedComposerMessage, { messageId }),
    persistComposerDraft: async (input: {
      readonly target: SessionRef;
      readonly draft: string;
    }) => {
      await rpc<unknown>(desktopIpc.persistComposerDraft, input);
    },
    updateComposerDraft: (composerDraft: string, target: SessionRef) =>
      rpc<DesktopAppState>(desktopIpc.updateComposerDraft, { target, composerDraft }),
    onPendingComposerDraftFlush: (handler: () => Promise<void>) => {
      pendingDraftFlushHandlers.add(handler);
      return () => {
        pendingDraftFlushHandlers.delete(handler);
      };
    },
    submitComposer: (text: string, options?: { readonly deliverAs?: "steer" | "followUp" }) =>
      rpc<DesktopAppState>(
        desktopIpc.submitComposer,
        options === undefined ? { text } : { text, options },
      ),
    getSessionTree: (target: WorkspaceSessionTarget) =>
      rpc<SessionTreeSnapshot>(desktopIpc.getSessionTree, { target }),
    navigateSessionTree: (
      target: WorkspaceSessionTarget,
      targetId: string,
      options?: NavigateSessionTreeOptions,
    ) =>
      rpc<{ readonly state: DesktopAppState; readonly result: NavigateSessionTreeResult }>(
        desktopIpc.navigateSessionTree,
        {
          target,
          targetId,
          ...(options === undefined ? {} : { options }),
        },
      ),
    listWorkspaceFiles: (workspaceId: string, options?: { readonly force?: boolean }) =>
      rpc<string[]>(
        desktopIpc.listWorkspaceFiles,
        options === undefined ? { workspaceId } : { workspaceId, options },
      ),
    readWorkspaceFile: (workspaceId: string, filePath: string) =>
      rpc<WorkspaceFilePreview>(desktopIpc.readWorkspaceFile, { workspaceId, filePath }),
    revealWorkspaceFile: async () => {},
    getChangedFiles: (workspaceId: string) =>
      rpc<ChangedFilesResult>(desktopIpc.getChangedFiles, { workspaceId }),
    getFileDiff: (workspaceId: string, filePath: string) =>
      rpc<string>(desktopIpc.getFileDiff, { workspaceId, filePath }),
    stageFile: async (workspaceId: string, filePath: string, stagingSourcePath?: string) => {
      await rpc<unknown>(desktopIpc.stageFile, {
        workspaceId,
        filePath,
        ...(stagingSourcePath === undefined ? {} : { sourcePath: stagingSourcePath }),
      });
    },
    onExtensionViewOpenFile: (listener: (event: ExtensionViewOpenFile) => void) =>
      events.subscribe<ExtensionViewOpenFile>(desktopIpc.extensionViewOpenFile, listener),
    runExtensionAction: (request: ExtensionActionRequest) =>
      rpc<ExtensionActionEffect | null>(desktopIpc.runExtensionAction, request),
    listExtensionViews: (target: SessionRef) =>
      rpc<readonly DesktopExtensionViewInfo[]>(desktopIpc.listExtensionViews, { target }),
    openExtensionView: (input: OpenExtensionViewInput) =>
      rpc<ExtensionViewConnection>(desktopIpc.openExtensionView, input),
    sendExtensionViewMessage: async (input: ExtensionViewMessage) => {
      await rpc<unknown>(desktopIpc.sendExtensionViewMessage, input);
    },
    closeExtensionView: async (connectionId: string) => {
      await rpc<unknown>(desktopIpc.closeExtensionView, { connectionId });
    },
    onExtensionViewMessage: (listener: (event: ExtensionViewMessage) => void) =>
      events.subscribe<ExtensionViewMessage>(desktopIpc.extensionViewMessage, listener),
    onExtensionViewCatalogChanged: (listener: (event: ExtensionViewCatalogChange) => void) =>
      events.subscribe<ExtensionViewCatalogChange>(
        desktopIpc.extensionViewCatalogChanged,
        listener,
      ),
    getTurnChanges: (input: TurnChangesInput) =>
      rpc<TurnChangesResult>(desktopIpc.getTurnChanges, input),
    getReview: (input: GetReviewInput) => rpc<ReviewResult>(desktopIpc.getReview, input),
    getReviewFile: (input: ReviewFileInput) =>
      rpc<ReviewFileResult>(desktopIpc.getReviewFile, input),
    setReviewFileReviewed: (input: SetReviewFileReviewedInput) =>
      rpc<SetReviewFileReviewedResult>(desktopIpc.setReviewFileReviewed, input),
    changeReviewFileStage: (input: ChangeReviewFileStageInput) =>
      rpc<ChangeReviewFileStageResult>(desktopIpc.changeReviewFileStage, input),
    toggleWindowMaximize: async () => {
      const windowHandle = getCurrentTauriWindow();
      if (!windowHandle) return;
      if (await windowHandle.isMaximized()) {
        await windowHandle.unmaximize();
      } else {
        await windowHandle.maximize();
      }
    },
    isMaximized: async () => {
      const windowHandle = getCurrentTauriWindow();
      return windowHandle ? windowHandle.isMaximized() : false;
    },
    onMaximizedChanged: (listener: (maximized: boolean) => void) =>
      events.subscribe<boolean>(EVENT_WINDOW_MAXIMIZED_CHANGED, listener),
    minimizeWindow: () => {
      const windowHandle = getCurrentTauriWindow();
      if (!windowHandle) return;
      void windowHandle.minimize().catch((error: unknown) => {
        console.error("[piApp] minimizeWindow failed", error);
      });
    },
    closeWindow: () => {
      const windowHandle = getCurrentTauriWindow();
      if (!windowHandle) return;
      void windowHandle.close().catch((error: unknown) => {
        console.error("[piApp] closeWindow failed", error);
      });
    },
    openExternal: async (url: string) => {
      await invokeCommand<void>("open_external", { url });
    },
    getThemeMode: async () => themeMode,
    getResolvedTheme: async () => resolvedTheme(),
    setThemeMode: async (mode: "system" | "light" | "dark") => {
      themeMode = mode;
      notifyThemeChanged();
      return rpc<DesktopAppState>("setThemeMode", { mode });
    },
    onThemeChanged: (callback: (theme: "light" | "dark") => void) => {
      themeListeners.add(callback);
      return () => {
        themeListeners.delete(callback);
      };
    },
    onWindowFocused: (listener: () => void) =>
      events.subscribe<unknown>(desktopIpc.windowFocused, () => listener()),
    relaunchApplication: async () => {
      await invokeCommand<void>("relaunch_application");
    },
  };

  return api;
}
