import { existsSync, statSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { parseDesktopHostAction } from "@pi-gui/extension-ui/browser";
import { parseExtensionAction } from "@pi-gui/session-driver";
import {
  type AppView,
  type ComposerAttachment,
  type DesktopAppState,
  type DesktopAppViewState,
  type SelectedTranscriptPatch,
  type SelectedTranscriptRecord,
  selectedTranscriptPatch,
} from "./contracts/desktop-state.js";
import type { StartThreadInput } from "./contracts/desktop-state.js";
import {
  decodeChangeReviewFileStageInput,
  decodeGetReviewInput,
  decodeReviewFileInput,
  decodeSetReviewFileReviewedInput,
  decodeTurnChangesInput,
} from "./contracts/review.js";
import {
  TERMINAL_EVENT_CHANNELS,
  type TerminalDataEvent,
  type TerminalErrorEvent,
  type TerminalEventChannel,
  type TerminalEventPayload,
  type TerminalExitEvent,
  type TerminalSize,
} from "./contracts/terminal.js";
import {
  expectSaveTaskWorkbenchTemplateInput,
  expectWorkspaceFileListOptions,
} from "./contracts/request-validation.js";
import type { ExtensionActionEffect } from "./contracts/extension-actions.js";
import type { PiDesktopExtensionObserver, PiDesktopExtensionRuntime } from "@pi-gui/pi-sdk-driver";
import { PiCoreStore, resolvePiCoreDataDir } from "./domain/pi-core-store.js";
import type { PiCoreStoreOptions } from "./domain/pi-core-store.js";
import { extensionFrameDocument } from "./domain/extensions/extension-frame-document.js";
import { runExtensionAction as runAppExtensionAction } from "./domain/extensions/app-operations.js";
import {
  performExtensionViewHostAction,
  type ExtensionViewHostActionHost,
} from "./domain/extensions/extension-view-actions.js";
import {
  DesktopExtensionViewOwner,
  type DesktopExtensionConnectionContext,
  type DesktopExtensionHostAsset,
} from "./domain/extensions/extension-view-owner.js";
import type { TurnCheckpointStore } from "./domain/review/checkpoint-store.js";
import {
  MAX_WRITE_LENGTH,
  TerminalService,
  type TerminalEventSink,
} from "./domain/terminal/terminal-service.js";
import { WorkbenchRequests } from "./domain/workbench/workbench-requests.js";
import { openExternalUrl } from "./open-external.js";
import {
  CORE_VERSION,
  JSON_RPC_ERRORS,
  MAX_MESSAGE_BYTES,
  NdjsonDecoder,
  PROTOCOL_VERSION,
} from "./protocol.js";

export interface StartPiCoreServerOptions {
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  initialWorkspacePaths?: readonly string[];
  agentDir?: string;
  store?: PiCoreStore;
  checkpointStore?: TurnCheckpointStore;
  driverOptions?: PiCoreStoreOptions["driverOptions"];
  openExternal?: (url: string) => Promise<void>;
  extensionHostAssets?: Readonly<Record<string, DesktopExtensionHostAsset>>;
}

export interface PiCoreServer {
  socketPath: string;
  dataDir: string;
  store: PiCoreStore;
  close(): Promise<void>;
}

type JsonRpcId = string | number | null;

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

export function resolveSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CORE_SOCKET?.trim();
  if (override) return override;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir && existsSync(runtimeDir) && statSync(runtimeDir).isDirectory()) {
    return path.join(runtimeDir, "pi-core", "pi-core.sock");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join("/tmp", `pi-core-${uid}`, "pi-core.sock");
}

async function ensureSocketDirectory(dir: string, secureExisting: boolean): Promise<void> {
  let exists = true;
  try {
    const stats = await lstat(dir);
    if (!stats.isDirectory()) throw new Error(`Socket directory is not a directory: ${dir}`);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
    exists = false;
  }
  if (!exists) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!exists || secureExisting) await chmod(dir, 0o700);
}

function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.connect(socketPath);
    let settled = false;
    probe.once("connect", () => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: Error) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      if (hasCode(error, "ECONNREFUSED") || hasCode(error, "ENOENT")) resolve(false);
      else reject(error);
    });
    probe.once("close", () => {
      if (settled) return;
      settled = true;
      resolve(false);
    });
  });
}

async function prepareSocketPath(
  socketPath: string,
  secureExistingDirectory: boolean,
): Promise<void> {
  await ensureSocketDirectory(path.dirname(socketPath), secureExistingDirectory);
  let stats;
  try {
    stats = await lstat(socketPath);
  } catch (error: unknown) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  if (!stats.isSocket()) {
    throw new Error(`Refusing to replace non-socket path: ${socketPath}`);
  }
  if (await probeSocket(socketPath)) {
    throw new Error(`pi-core is already running at ${socketPath}`);
  }
  try {
    await unlink(socketPath);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function removeSocketFile(socketPath: string): void {
  try {
    unlinkSync(socketPath);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown) {
  return data === undefined
    ? { jsonrpc: "2.0", id, error: { code, message } }
    : { jsonrpc: "2.0", id, error: { code, message, data } };
}

function readProtocolVersion(params: unknown): number | undefined {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return undefined;
  const value = (params as Record<string, unknown>).protocolVersion;
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

class RpcFailure extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcFailure";
    this.code = code;
    this.data = data;
  }
}

function invalidParams(message: string): RpcFailure {
  return new RpcFailure(JSON_RPC_ERRORS.invalidParams, message);
}

function paramsObject(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {};
  if (typeof params !== "object" || Array.isArray(params)) {
    throw invalidParams("Params must be an object");
  }
  return params as Record<string, unknown>;
}

function readStringValue(
  params: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): string {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  if (typeof params.value === "string" && params.value.length > 0) return params.value;
  throw invalidParams(`${label} is required`);
}

function readOptionalString(
  params: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string") return value;
  }
  return typeof params.value === "string" ? params.value : undefined;
}

function readBoolean(
  params: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): boolean {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "boolean") return value;
  }
  throw invalidParams(`${label} must be a boolean`);
}

function readStringArray(
  params: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): string[] {
  const value = keys.map((key) => params[key]).find((entry) => entry !== undefined);
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw invalidParams(`${label} must be an array of strings`);
  }
  return value;
}

function readObject(
  params: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  }
  throw invalidParams(`${label} must be an object`);
}

function readTerminalString(
  params: Record<string, unknown>,
  keys: readonly string[],
  label: string,
  allowEmpty = false,
): string {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && (allowEmpty || value.length > 0)) return value;
  }
  throw invalidParams(`${label} is required`);
}

function readTerminalSize(
  params: Record<string, unknown>,
  required: boolean,
): Partial<TerminalSize> | undefined {
  const raw =
    params.size !== undefined
      ? params.size
      : "cols" in params || "rows" in params
        ? params
        : undefined;
  if (raw === undefined) {
    if (required) throw invalidParams("size is required");
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalidParams("size must be an object");
  }
  const record = raw as Record<string, unknown>;
  const size: { cols?: number; rows?: number } = {};
  for (const key of ["cols", "rows"] as const) {
    const value = record[key];
    if (value === undefined) {
      if (required) throw invalidParams(`size.${key} is required`);
      continue;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      throw invalidParams(`size.${key} must be a positive integer`);
    }
    size[key] = value;
  }
  return size;
}

function sessionTargetFromParams(
  params: Record<string, unknown>,
  store: PiCoreStore,
): { workspaceId: string; sessionId: string } {
  const nested = params.target ?? params.sessionRef ?? params.session ?? params.ref;
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
    const record = nested as Record<string, unknown>;
    const workspaceId = record.workspaceId ?? record.workspace;
    const sessionId = record.sessionId ?? record.session;
    if (typeof workspaceId === "string" && typeof sessionId === "string") {
      return { workspaceId, sessionId };
    }
  }
  const workspaceId = params.workspaceId;
  const sessionId = params.sessionId;
  if (typeof workspaceId === "string" && typeof sessionId === "string") {
    return { workspaceId, sessionId };
  }
  const selected = store.selectedSessionRef();
  if (selected) return selected;
  throw invalidParams("workspaceId and sessionId are required");
}

function optionalSessionTarget(
  params: Record<string, unknown>,
  store: PiCoreStore,
): { workspaceId: string; sessionId: string } | undefined {
  try {
    return sessionTargetFromParams(params, store);
  } catch {
    return undefined;
  }
}

function decodeOrInvalid<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    throw invalidParams(error instanceof Error ? error.message : String(error));
  }
}

function reviewParams(params: Record<string, unknown>): Record<string, unknown> {
  const nested = params.input;
  const raw =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : params;
  if (
    !("target" in raw) &&
    typeof raw.workspaceId === "string" &&
    typeof raw.sessionId === "string"
  ) {
    const { workspaceId, sessionId, ...rest } = raw;
    return { target: { workspaceId, sessionId }, ...rest };
  }
  return raw;
}

function viewFromParams(params: Record<string, unknown>): DesktopAppViewState | undefined {
  const view = params.view;
  if (typeof view === "object" && view !== null && !Array.isArray(view)) {
    return view as DesktopAppViewState;
  }
  if (
    "selectedWorkspaceId" in params ||
    "selectedSessionId" in params ||
    "activeView" in params ||
    "sidebarCollapsed" in params
  ) {
    return params as DesktopAppViewState;
  }
  return undefined;
}

function attachmentsFromParams(params: Record<string, unknown>): ComposerAttachment[] | undefined {
  const raw = params.attachments;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw invalidParams("attachments must be an array");
  return raw as ComposerAttachment[];
}

function methodFor(method: string): string {
  const aliases: Record<string, string> = {
    "app:ping": "ping",
    "pi-gui:handshake": "hello",
    hello: "hello",
    ping: "ping",
    "pi-gui:state-request": "getState",
    stateRequest: "getState",
    state: "getState",
    getState: "getState",
    "pi-gui:selected-transcript-request": "getTranscript",
    selectedTranscriptRequest: "getTranscript",
    getTranscript: "getTranscript",
    getSelectedTranscript: "getTranscript",
    selectedTranscript: "getTranscript",
    "pi-gui:selected-transcript-resend": "resendTranscript",
    selectedTranscriptResend: "resendTranscript",
    resendSelectedTranscript: "resendTranscript",
    "pi-gui:get-task-workbench-template": "getTaskWorkbenchTemplate",
    getTaskWorkbenchTemplate: "getTaskWorkbenchTemplate",
    "pi-gui:save-task-workbench-template": "saveTaskWorkbenchTemplate",
    saveTaskWorkbenchTemplate: "saveTaskWorkbenchTemplate",
    "pi-gui:add-workspace-path": "addWorkspace",
    addWorkspacePath: "addWorkspace",
    addWorkspace: "addWorkspace",
    listWorkspaces: "listWorkspaces",
    "list-workspaces": "listWorkspaces",
    "pi-gui:select-workspace": "selectWorkspace",
    selectWorkspace: "selectWorkspace",
    "pi-gui:rename-workspace": "renameWorkspace",
    renameWorkspace: "renameWorkspace",
    "pi-gui:remove-workspace": "removeWorkspace",
    removeWorkspace: "removeWorkspace",
    "pi-gui:reorder-workspaces": "reorderWorkspaces",
    reorderWorkspaces: "reorderWorkspaces",
    "pi-gui:reorder-pinned-sessions": "reorderPinnedSessions",
    reorderPinnedSessions: "reorderPinnedSessions",
    "pi-gui:sync-current-workspace": "syncCurrentWorkspace",
    syncCurrentWorkspace: "syncCurrentWorkspace",
    refreshWorkspace: "syncCurrentWorkspace",
    "pi-gui:select-session": "selectSession",
    selectSession: "selectSession",
    "pi-gui:create-session": "createSession",
    createSession: "createSession",
    "pi-gui:start-thread": "startThread",
    startThread: "startThread",
    "pi-gui:fork-thread": "forkThread",
    forkThread: "forkThread",
    forkSession: "forkThread",
    "pi-gui:rename-session": "renameSession",
    renameSession: "renameSession",
    "pi-gui:archive-session": "archiveSession",
    archiveSession: "archiveSession",
    "pi-gui:unarchive-session": "unarchiveSession",
    unarchiveSession: "unarchiveSession",
    "pi-gui:mark-session-read": "markSessionRead",
    markSessionRead: "markSessionRead",
    "pi-gui:set-session-pinned": "setSessionPinned",
    setSessionPinned: "setSessionPinned",
    closeSession: "closeSession",
    "pi-gui:close-session": "closeSession",
    listSessions: "listSessions",
    "pi-gui:cancel-current-run": "cancelCurrentRun",
    cancelCurrentRun: "cancelCurrentRun",
    abort: "cancelCurrentRun",
    "pi-gui:get-session-tree": "getSessionTree",
    getSessionTree: "getSessionTree",
    "pi-gui:navigate-session-tree": "navigateSessionTree",
    navigateSessionTree: "navigateSessionTree",
    "pi-gui:respond-to-host-ui-request": "respondToHostUiRequest",
    respondToHostUiRequest: "respondToHostUiRequest",
    "pi-gui:submit-composer": "sendPrompt",
    submitComposer: "sendPrompt",
    sendPrompt: "sendPrompt",
    sendMessage: "sendPrompt",
    "pi-gui:update-composer-draft": "updateComposerDraft",
    updateComposerDraft: "updateComposerDraft",
    "pi-gui:persist-composer-draft": "updateComposerDraft",
    persistComposerDraft: "updateComposerDraft",
    "pi-gui:add-composer-attachments": "addComposerAttachments",
    addComposerAttachments: "addComposerAttachments",
    "pi-gui:remove-composer-attachment": "removeComposerAttachment",
    removeComposerAttachment: "removeComposerAttachment",
    "pi-gui:edit-queued-composer-message": "editQueuedComposerMessage",
    editQueuedComposerMessage: "editQueuedComposerMessage",
    "pi-gui:cancel-queued-composer-edit": "cancelQueuedComposerEdit",
    cancelQueuedComposerEdit: "cancelQueuedComposerEdit",
    "pi-gui:remove-queued-composer-message": "removeQueuedComposerMessage",
    removeQueuedComposerMessage: "removeQueuedComposerMessage",
    "pi-gui:steer-queued-composer-message": "steerQueuedComposerMessage",
    steerQueuedComposerMessage: "steerQueuedComposerMessage",
    steer: "steer",
    followUp: "followUp",
    getComposer: "getComposer",
    "pi-gui:set-active-view": "setActiveView",
    setActiveView: "setActiveView",
    "pi-gui:set-sidebar-collapsed": "setSidebarCollapsed",
    setSidebarCollapsed: "setSidebarCollapsed",
    "pi-gui:set-thread-grouping": "setThreadGrouping",
    setThreadGrouping: "setThreadGrouping",
    "pi-gui:set-workspace-collapsed": "setWorkspaceCollapsed",
    setWorkspaceCollapsed: "setWorkspaceCollapsed",
    "pi-gui:set-notification-preferences": "setNotificationPreferences",
    setNotificationPreferences: "setNotificationPreferences",
    "pi-gui:set-integrated-terminal-shell": "setIntegratedTerminalShell",
    setIntegratedTerminalShell: "setIntegratedTerminalShell",
    "pi-gui:set-enable-transparency": "setEnableTransparency",
    setEnableTransparency: "setEnableTransparency",
    setThemeMode: "setThemeMode",
    setThemePresetId: "setThemePresetId",
    "pi-gui:refresh-runtime": "refreshRuntime",
    refreshRuntime: "refreshRuntime",
    "pi-gui:set-model-settings-scope-mode": "setModelSettingsScopeMode",
    setModelSettingsScopeMode: "setModelSettingsScopeMode",
    "pi-gui:set-default-model": "setDefaultModel",
    setDefaultModel: "setDefaultModel",
    "pi-gui:set-default-thinking-level": "setDefaultThinkingLevel",
    setDefaultThinkingLevel: "setDefaultThinkingLevel",
    "pi-gui:set-session-model": "setSessionModel",
    setSessionModel: "setSessionModel",
    "pi-gui:set-session-thinking-level": "setSessionThinkingLevel",
    setSessionThinkingLevel: "setSessionThinkingLevel",
    "pi-gui:set-enable-skill-commands": "setEnableSkillCommands",
    setEnableSkillCommands: "setEnableSkillCommands",
    "pi-gui:set-scoped-model-patterns": "setScopedModelPatterns",
    setScopedModelPatterns: "setScopedModelPatterns",
    "pi-gui:set-skill-enabled": "setSkillEnabled",
    setSkillEnabled: "setSkillEnabled",
    "pi-gui:set-extension-enabled": "setExtensionEnabled",
    setExtensionEnabled: "setExtensionEnabled",
    "pi-gui:logout-provider": "logoutProvider",
    logoutProvider: "logoutProvider",
    "pi-gui:set-provider-api-key": "setProviderApiKey",
    setProviderApiKey: "setProviderApiKey",
    "pi-gui:run-extension-action": "runExtensionAction",
    runExtensionAction: "runExtensionAction",
    runExtensionCommand: "runExtensionCommand",
    "pi-gui:list-extension-views": "listExtensionViews",
    listExtensionViews: "listExtensionViews",
    "pi-gui:open-extension-view": "openExtensionView",
    openExtensionView: "openExtensionView",
    "pi-gui:send-extension-view-message": "sendExtensionViewMessage",
    sendExtensionViewMessage: "sendExtensionViewMessage",
    "pi-gui:close-extension-view": "closeExtensionView",
    closeExtensionView: "closeExtensionView",
    "pi-gui:get-extension-view-document": "getExtensionViewDocument",
    getExtensionViewDocument: "getExtensionViewDocument",
    "pi-gui:get-extension-view-asset": "getExtensionViewAsset",
    getExtensionViewAsset: "getExtensionViewAsset",
    "pi-gui:get-state": "getState",
    getStateForView: "getState",
    "pi-gui:transcript-request": "getTranscript",
    transcriptRequest: "getTranscript",
    "pi-gui:list-workspaces": "listWorkspaces",
    "pi-gui:send-prompt": "sendPrompt",
    "pi-gui:create-worktree": "createWorktree",
    createWorktree: "createWorktree",
    "pi-gui:remove-worktree": "removeWorktree",
    removeWorktree: "removeWorktree",
    listWorktrees: "listWorktrees",
    getWorktrees: "listWorktrees",
    "pi-gui:list-worktrees": "listWorktrees",
    "pi-gui:list-workspace-files": "listWorkspaceFiles",
    listWorkspaceFiles: "listWorkspaceFiles",
    "pi-gui:read-workspace-file": "readWorkspaceFile",
    readWorkspaceFile: "readWorkspaceFile",
    "pi-gui:get-changed-files": "getChangedFiles",
    getChangedFiles: "getChangedFiles",
    "pi-gui:get-file-diff": "getFileDiff",
    getFileDiff: "getFileDiff",
    "pi-gui:stage-file": "stageFile",
    stageFile: "stageFile",
    "pi-gui:get-turn-changes": "getTurnChanges",
    getTurnChanges: "getTurnChanges",
    "pi-gui:get-review": "getReview",
    getReview: "getReview",
    "pi-gui:get-review-file": "getReviewFile",
    getReviewFile: "getReviewFile",
    "pi-gui:set-review-file-reviewed": "setReviewFileReviewed",
    setReviewFileReviewed: "setReviewFileReviewed",
    "pi-gui:change-review-file-stage": "changeReviewFileStage",
    changeReviewFileStage: "changeReviewFileStage",
    "pi-gui:send-child-thread-follow-up": "sendChildThreadFollowUp",
    sendChildThreadFollowUp: "sendChildThreadFollowUp",
    "pi-gui:set-child-supervision-loop": "setChildSupervisionLoop",
    setChildSupervisionLoop: "setChildSupervisionLoop",
    "pi-gui:create-scheduled-task": "createScheduledTask",
    createScheduledTask: "createScheduledTask",
    "pi-gui:update-scheduled-task": "updateScheduledTask",
    updateScheduledTask: "updateScheduledTask",
    "pi-gui:delete-scheduled-task": "deleteScheduledTask",
    deleteScheduledTask: "deleteScheduledTask",
    "pi-gui:begin-scheduled-task-interview": "beginScheduledTaskInterview",
    beginScheduledTaskInterview: "beginScheduledTaskInterview",
    "pi-gui:list-custom-providers": "listCustomProviders",
    listCustomProviders: "listCustomProviders",
    "pi-gui:set-custom-provider": "setCustomProvider",
    setCustomProvider: "setCustomProvider",
    "pi-gui:delete-custom-provider": "deleteCustomProvider",
    deleteCustomProvider: "deleteCustomProvider",
    "pi-gui:list-mcp-servers": "listMcpServers",
    listMcpServers: "listMcpServers",
    "pi-gui:add-mcp-server": "addMcpServer",
    addMcpServer: "addMcpServer",
    "pi-gui:remove-mcp-server": "removeMcpServer",
    removeMcpServer: "removeMcpServer",
    "pi-gui:set-mcp-server-enabled": "setMcpServerEnabled",
    setMcpServerEnabled: "setMcpServerEnabled",
    "pi-gui:set-codemode-always-on": "setCodemodeAlwaysOn",
    setCodemodeAlwaysOn: "setCodemodeAlwaysOn",
    "pi-gui:terminal-ensure-panel": "ensureTerminalPanel",
    terminalEnsurePanel: "ensureTerminalPanel",
    ensureTerminalPanel: "ensureTerminalPanel",
    ensurePanel: "ensureTerminalPanel",
    "pi-gui:terminal-create-session": "createTerminalSession",
    terminalCreateSession: "createTerminalSession",
    createTerminalSession: "createTerminalSession",
    "pi-gui:terminal-set-active-session": "setActiveTerminalSession",
    terminalSetActiveSession: "setActiveTerminalSession",
    setActiveTerminalSession: "setActiveTerminalSession",
    setActiveSession: "setActiveTerminalSession",
    "pi-gui:terminal-write": "writeTerminal",
    terminalWrite: "writeTerminal",
    writeTerminal: "writeTerminal",
    write: "writeTerminal",
    "pi-gui:terminal-resize": "resizeTerminal",
    terminalResize: "resizeTerminal",
    resizeTerminal: "resizeTerminal",
    resize: "resizeTerminal",
    "pi-gui:terminal-restart-session": "restartTerminalSession",
    terminalRestartSession: "restartTerminalSession",
    restartTerminalSession: "restartTerminalSession",
    terminalRestart: "restartTerminalSession",
    restart: "restartTerminalSession",
    "pi-gui:terminal-close-session": "closeTerminalSession",
    terminalCloseSession: "closeTerminalSession",
    closeTerminalSession: "closeTerminalSession",
    close: "closeTerminalSession",
    "pi-gui:terminal-set-title": "setTerminalTitle",
    terminalSetTitle: "setTerminalTitle",
    setTerminalTitle: "setTerminalTitle",
    setTitle: "setTerminalTitle",
    "pi-gui:terminal-set-focused": "terminalSetFocused",
    terminalSetFocused: "terminalSetFocused",
    setTerminalFocused: "terminalSetFocused",
  };
  return aliases[method] ?? method;
}

interface RequestContext {
  readonly store: PiCoreStore;
  readonly connection: ClientConnection;
  readonly hasId: boolean;
  readonly extensionRuntime: ExtensionHostRuntime;
}

interface ExtensionHostRuntime {
  readonly owner: DesktopExtensionViewOwner;
  readonly pendingActions: Map<string, Set<string>>;
  readonly connectionOwners: Map<string, number>;
  readonly openExternal: (url: string) => Promise<void>;
}

const TERMINAL_COALESCE_INTERVAL_MS = 8;
const TERMINAL_COALESCE_MAX_CHARS = 32 * 1024;
const TERMINAL_MAX_PENDING_CHARS = 128 * 1024;
const TERMINAL_SOCKET_HIGH_WATER_BYTES = 1024 * 1024;

class ClientConnection implements TerminalEventSink {
  readonly clientId: number;
  private readonly queue: string[] = [];
  private waitingDrain = false;
  private ending = false;
  private pendingState: DesktopAppState | undefined;
  private pendingTranscript = false;
  private pendingTranscriptPayload: SelectedTranscriptRecord | null = null;
  private hasPublishedTranscript = false;
  private lastPublishedTranscript: SelectedTranscriptRecord | null = null;
  private hasPublishedCatalog = false;
  private lastPublishedCatalog: DesktopAppState["runtimeByWorkspace"] | undefined;
  private closed = false;
  private readonly terminalPending = new Map<string, string>();
  private terminalPendingChars = 0;
  private terminalFlushTimer: NodeJS.Timeout | undefined;
  private terminalCoalesceWindowOpen = false;
  private readonly terminalBackpressuredIds = new Set<string>();
  private readonly unsubscribeState: () => void;
  private readonly unsubscribeTranscript: () => void;
  private readonly unsubscribeExtensionUi: () => void;

  constructor(
    private readonly socket: net.Socket,
    private readonly store: PiCoreStore,
    clientId: number,
    private readonly terminalService: TerminalService,
    private readonly onClose: () => void,
  ) {
    this.clientId = clientId;
    this.unsubscribeState = store.subscribe((state) => this.queueState(state), {
      emitInitial: false,
    });
    this.unsubscribeTranscript = store.subscribeToSelectedTranscript(
      (payload) => this.queueTranscript(payload),
      { emitInitial: false },
    );
    this.unsubscribeExtensionUi = store.subscribeToExtensionUi((update) => {
      this.writeEvent("pi-gui:extension-ui-changed", update);
    });
    socket.on("close", () => this.cleanup());
    socket.on("error", () => socket.destroy());
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeState();
    this.unsubscribeTranscript();
    this.unsubscribeExtensionUi();
    this.queue.length = 0;
    this.pendingState = undefined;
    this.pendingTranscript = false;
    if (this.terminalFlushTimer) {
      clearTimeout(this.terminalFlushTimer);
      this.terminalFlushTimer = undefined;
    }
    this.terminalCoalesceWindowOpen = false;
    this.terminalPending.clear();
    this.terminalPendingChars = 0;
    this.terminalBackpressuredIds.clear();
    this.onClose();
  }

  private encode(message: Record<string, unknown>): string | undefined {
    let json: string;
    try {
      json = JSON.stringify(message);
    } catch {
      return undefined;
    }
    const frame = `${json}\n`;
    if (Buffer.byteLength(frame, "utf8") > MAX_MESSAGE_BYTES) return undefined;
    return frame;
  }

  sendResponse(message: Record<string, unknown>): void {
    if (this.closed || this.socket.destroyed || this.socket.writableEnded || this.ending) return;
    const frame = this.encode(message);
    if (frame === undefined) {
      const cached = message.id;
      if (cached !== undefined && cached !== null) {
        const errorFrame = this.encode(
          errorResponse(cached as JsonRpcId, JSON_RPC_ERRORS.messageTooLarge, "Message too large", {
            maxMessageBytes: MAX_MESSAGE_BYTES,
          }),
        );
        if (errorFrame !== undefined) {
          this.queue.push(errorFrame);
          this.flushOutgoing();
        }
      }
      return;
    }
    this.queue.push(frame);
    this.flushOutgoing();
  }

  private writeEvent(method: string, params: unknown): boolean {
    if (this.closed || this.socket.destroyed || this.socket.writableEnded || this.ending) {
      return true;
    }
    const frame = this.encode({ jsonrpc: "2.0", method, params });
    if (frame === undefined) return true;
    if (this.waitingDrain) {
      this.queue.push(frame);
      return false;
    }
    if (!this.socket.write(frame)) {
      this.waitingDrain = true;
      this.socket.once("drain", () => this.handleDrain());
      return false;
    }
    return true;
  }

  isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && !this.socket.writableEnded && !this.ending;
  }

  /** Pushes a non-terminal JSON-RPC event to the owning client. */
  pushEvent(method: string, params: unknown): void {
    this.writeEvent(method, params);
  }

  sendEvent(channel: TerminalEventChannel, payload: TerminalEventPayload): boolean {
    switch (channel) {
      case TERMINAL_EVENT_CHANNELS.data: {
        const event = payload as TerminalDataEvent;
        return this.enqueueTerminalData(event.terminalId, event.data);
      }
      case TERMINAL_EVENT_CHANNELS.exit:
      case TERMINAL_EVENT_CHANNELS.error: {
        const event = payload as TerminalExitEvent | TerminalErrorEvent;
        this.flushTerminalDataFor(event.terminalId);
        this.writeEvent(channel, payload);
        this.maybeResumeTerminalOutput();
        return true;
      }
      default:
        return true;
    }
  }

  private hasTerminalSocketPressure(): boolean {
    return (
      this.waitingDrain ||
      this.socket.writableNeedDrain ||
      this.socket.writableLength >= TERMINAL_SOCKET_HIGH_WATER_BYTES
    );
  }

  private enqueueTerminalData(terminalId: string, data: string): boolean {
    if (!this.isOpen()) return true;
    if (data.length === 0) return true;
    this.terminalPending.set(terminalId, (this.terminalPending.get(terminalId) ?? "") + data);
    this.terminalPendingChars += data.length;
    if (!this.hasTerminalSocketPressure()) {
      if (!this.terminalCoalesceWindowOpen) {
        this.openTerminalCoalesceWindow();
        this.flushTerminalData();
      } else if (this.terminalPendingChars >= TERMINAL_COALESCE_MAX_CHARS) {
        this.flushTerminalData();
      }
    }
    const backpressured =
      this.hasTerminalSocketPressure() || this.terminalPendingChars >= TERMINAL_MAX_PENDING_CHARS;
    if (backpressured) {
      this.terminalBackpressuredIds.add(terminalId);
      return false;
    }
    return true;
  }

  private openTerminalCoalesceWindow(): void {
    if (this.terminalFlushTimer) return;
    this.terminalCoalesceWindowOpen = true;
    this.terminalFlushTimer = setTimeout(() => {
      this.terminalFlushTimer = undefined;
      this.terminalCoalesceWindowOpen = false;
      this.flushTerminalData();
      this.maybeResumeTerminalOutput();
    }, TERMINAL_COALESCE_INTERVAL_MS);
    this.terminalFlushTimer.unref?.();
  }

  private flushTerminalDataFor(terminalId: string): void {
    const data = this.terminalPending.get(terminalId);
    if (!data) return;
    this.terminalPending.delete(terminalId);
    this.terminalPendingChars = Math.max(0, this.terminalPendingChars - data.length);
    const payload: TerminalDataEvent = { terminalId, data };
    this.writeEvent(TERMINAL_EVENT_CHANNELS.data, payload);
  }

  private flushTerminalData(): void {
    if (!this.isOpen() || this.hasTerminalSocketPressure()) return;
    while (this.terminalPending.size > 0) {
      const next = this.terminalPending.entries().next();
      if (next.done) break;
      const [terminalId, data] = next.value;
      this.terminalPending.delete(terminalId);
      this.terminalPendingChars = Math.max(0, this.terminalPendingChars - data.length);
      const payload: TerminalDataEvent = { terminalId, data };
      const accepted = this.writeEvent(TERMINAL_EVENT_CHANNELS.data, payload);
      if (!accepted || this.hasTerminalSocketPressure()) break;
    }
  }

  private maybeResumeTerminalOutput(): void {
    if (
      this.closed ||
      this.terminalBackpressuredIds.size === 0 ||
      this.waitingDrain ||
      this.terminalPendingChars > 0 ||
      this.hasTerminalSocketPressure()
    ) {
      return;
    }
    const terminalIds = [...this.terminalBackpressuredIds];
    this.terminalBackpressuredIds.clear();
    for (const terminalId of terminalIds) {
      this.terminalService.resumeOutput(terminalId);
    }
  }

  private handleDrain(): void {
    this.waitingDrain = false;
    this.flushOutgoing();
    if (this.waitingDrain || this.closed) return;
    this.flushTerminalData();
    this.maybeResumeTerminalOutput();
  }

  private stateForPush(state: DesktopAppState): DesktopAppState {
    const pushed: DesktopAppState =
      state.orchestrationChildren.length === 0 ? state : { ...state, orchestrationChildren: [] };
    if (this.hasPublishedCatalog && this.lastPublishedCatalog === pushed.runtimeByWorkspace) {
      const { runtimeByWorkspace: _unchanged, ...withoutCatalog } = pushed;
      return withoutCatalog as DesktopAppState;
    }
    this.hasPublishedCatalog = true;
    this.lastPublishedCatalog = pushed.runtimeByWorkspace;
    return pushed;
  }

  private sendStateNow(state: DesktopAppState): void {
    const payload = this.stateForPush(state);
    this.writeEvent("pi-gui:state-changed", payload);
  }

  queueState(state: DesktopAppState): void {
    if (this.closed || this.socket.destroyed) return;
    if (
      this.waitingDrain ||
      this.pendingState !== undefined ||
      this.queue.length > 0 ||
      this.socket.writableLength > 1024 * 1024
    ) {
      this.pendingState = state;
      return;
    }
    this.sendStateNow(state);
  }

  private sendTranscriptNow(payload: SelectedTranscriptRecord | null): void {
    const previous = this.lastPublishedTranscript;
    if (payload) {
      if (
        this.hasPublishedTranscript &&
        previous &&
        previous.workspaceId === payload.workspaceId &&
        previous.sessionId === payload.sessionId &&
        previous.transcript === payload.transcript &&
        previous.schemaInfo === payload.schemaInfo
      ) {
        return;
      }
    } else if (this.hasPublishedTranscript && previous === null) {
      return;
    }
    this.hasPublishedTranscript = true;
    this.lastPublishedTranscript = payload;
    const patch: SelectedTranscriptPatch | undefined =
      previous && payload ? selectedTranscriptPatch(previous, payload) : undefined;
    if (patch && patch.deleteCount === 0 && patch.rows.length === 0) return;
    this.writeEvent("pi-gui:selected-transcript-changed", patch ?? payload);
  }

  queueTranscript(payload: SelectedTranscriptRecord | null): void {
    if (this.closed || this.socket.destroyed) return;
    if (
      this.waitingDrain ||
      this.pendingTranscript ||
      this.queue.length > 0 ||
      this.socket.writableLength > 1024 * 1024
    ) {
      this.pendingTranscript = true;
      this.pendingTranscriptPayload = payload;
      return;
    }
    this.sendTranscriptNow(payload);
  }

  async resendTranscript(): Promise<void> {
    this.hasPublishedTranscript = false;
    this.lastPublishedTranscript = null;
    try {
      const payload = await this.store.getSelectedTranscript();
      this.queueTranscript(payload);
    } catch (error) {
      console.error("[pi-core] selected transcript resend failed", error);
    }
  }

  flushOutgoing(): void {
    if (this.closed || this.socket.destroyed) return;
    if (this.waitingDrain) return;
    while (true) {
      while (this.queue.length > 0) {
        const frame = this.queue.shift();
        if (frame === undefined) break;
        if (!this.socket.write(frame)) {
          this.waitingDrain = true;
          this.socket.once("drain", () => this.handleDrain());
          return;
        }
      }
      if (this.pendingState !== undefined) {
        const state = this.pendingState;
        this.pendingState = undefined;
        const payload = this.stateForPush(state);
        const frame = this.encode({
          jsonrpc: "2.0",
          method: "pi-gui:state-changed",
          params: payload,
        });
        if (frame !== undefined && !this.socket.write(frame)) {
          this.waitingDrain = true;
          this.socket.once("drain", () => this.handleDrain());
          return;
        }
        continue;
      }
      if (this.pendingTranscript) {
        const payload = this.pendingTranscriptPayload;
        this.pendingTranscript = false;
        this.pendingTranscriptPayload = null;
        const previous = this.lastPublishedTranscript;
        if (payload) {
          if (
            this.hasPublishedTranscript &&
            previous &&
            previous.workspaceId === payload.workspaceId &&
            previous.sessionId === payload.sessionId &&
            previous.transcript === payload.transcript &&
            previous.schemaInfo === payload.schemaInfo
          ) {
            continue;
          }
        } else if (this.hasPublishedTranscript && previous === null) {
          continue;
        }
        this.hasPublishedTranscript = true;
        this.lastPublishedTranscript = payload;
        const patch: SelectedTranscriptPatch | undefined =
          previous && payload ? selectedTranscriptPatch(previous, payload) : undefined;
        if (patch && patch.deleteCount === 0 && patch.rows.length === 0) continue;
        const frame = this.encode({
          jsonrpc: "2.0",
          method: "pi-gui:selected-transcript-changed",
          params: patch ?? payload,
        });
        if (frame !== undefined && !this.socket.write(frame)) {
          this.waitingDrain = true;
          this.socket.once("drain", () => this.handleDrain());
          return;
        }
        continue;
      }
      break;
    }
    if (this.ending && !this.socket.writableEnded) {
      this.socket.end(() => this.socket.destroy());
    }
  }

  endAfterFlush(): void {
    this.ending = true;
    if (
      this.queue.length === 0 &&
      this.pendingState === undefined &&
      !this.pendingTranscript &&
      !this.waitingDrain
    ) {
      if (!this.socket.writableEnded) this.socket.end();
    } else {
      this.flushOutgoing();
    }
  }
}

function serverExtensionHostActionHost(
  store: PiCoreStore,
  runtime: ExtensionHostRuntime,
  connection: ClientConnection,
  context: DesktopExtensionConnectionContext,
): ExtensionViewHostActionHost {
  const requireCurrentTask = () => {
    runtime.owner.getConnectionContext(context.connectionId, connection.clientId);
    const state = store.snapshot();
    if (
      state.activeView !== "threads" ||
      state.selectedWorkspaceId !== context.target.workspaceId ||
      state.selectedSessionId !== context.target.sessionId
    ) {
      throw new Error("Return to the extension's task to use this action");
    }
  };
  return {
    requireCurrentTask,
    workspacePath: (workspaceId) => store.getWorkspacePath(workspaceId),
    workspaces: () => store.getWorkspaceRecords(),
    openExternal: runtime.openExternal,
    selectThread: async (resolve) => {
      setImmediate(() => {
        const run = async () => {
          try {
            requireCurrentTask();
          } catch {
            // The user already left the view's task; there is nothing to switch from.
            return;
          }
          try {
            const state = await store.selectSession(resolve());
            if (state.lastError) throw new Error(state.lastError);
          } catch (error) {
            await store.withError(error);
          }
        };
        void run().catch((error: unknown) => {
          console.error("[extension-view] open thread failed", error);
        });
      });
    },
    runStateAction: (action) => action(),
    createSession: (input) => store.createSession(input),
    updateComposerDraft: (target, draft) => store.updateComposerDraft(target, draft),
    openFile: (event) => connection.pushEvent("pi-gui:extension-view-open-file", event),
  };
}

async function runCardExtensionAction(
  store: PiCoreStore,
  runtime: ExtensionHostRuntime,
  target: { readonly workspaceId: string; readonly sessionId: string },
  action: Parameters<typeof runAppExtensionAction>[2],
): Promise<ExtensionActionEffect | null> {
  const host = {
    workspacePath: (workspaceId: string) => store.getWorkspacePath(workspaceId),
    openExternal: runtime.openExternal,
    runExtensionCommand: async (
      targetRef: { readonly workspaceId: string; readonly sessionId: string },
      command: string,
    ) => {
      await store.runExtensionCommand(targetRef, command);
    },
    workspaces: () => store.getWorkspaceRecords(),
    selectThread: async (
      resolve: () => { readonly workspaceId: string; readonly sessionId: string },
    ) => {
      const state = await store.selectSession(resolve());
      if (state.lastError) throw new Error(state.lastError);
    },
  };
  try {
    return (await runAppExtensionAction(host, target, action)) ?? null;
  } catch (error) {
    store.reportExtensionActionFailure(target, error);
    return null;
  }
}

function closeClientExtensionViews(runtime: ExtensionHostRuntime, clientId: number): void {
  runtime.owner.closeSender(clientId);
  for (const [connectionId, ownerId] of runtime.connectionOwners) {
    if (ownerId !== clientId) continue;
    runtime.connectionOwners.delete(connectionId);
    runtime.pendingActions.delete(connectionId);
  }
}

async function dispatch(
  method: string,
  params: Record<string, unknown>,
  store: PiCoreStore,
  connection: ClientConnection,
  hasId: boolean,
  terminalService: TerminalService,
  workbench: WorkbenchRequests,
  extensionRuntime: ExtensionHostRuntime,
): Promise<unknown> {
  switch (method) {
    case "getState": {
      const view = viewFromParams(params);
      return view ? store.getStateForView(view) : store.getState();
    }
    case "getToolOutputImage": {
      const url = readStringValue(params, ["url", "src"], "url");
      const response = store.transcriptImageResponse(url);
      if (response.status !== 200) {
        throw new RpcFailure(-32004, "Image not found");
      }
      const mimeType = response.headers.get("content-type") ?? "application/octet-stream";
      const bytes = Buffer.from(await response.arrayBuffer());
      return { mimeType, data: bytes.toString("base64") };
    }
    case "getTranscript": {
      const nested = params.target ?? params.sessionRef ?? params.session ?? params.ref;
      const workspaceId = params.workspaceId;
      const sessionId = params.sessionId;
      if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
        const target = sessionTargetFromParams({ target: nested }, store);
        return store.getSelectedTranscriptFor(target);
      }
      if (typeof workspaceId === "string" && typeof sessionId === "string") {
        return store.getSelectedTranscriptFor({ workspaceId, sessionId });
      }
      const view = viewFromParams(params);
      return view ? store.getSelectedTranscriptForView(view) : store.getSelectedTranscript();
    }
    case "resendTranscript": {
      if (!hasId) {
        await connection.resendTranscript();
        return undefined;
      }
      await connection.resendTranscript();
      return { ok: true };
    }
    case "getTaskWorkbenchTemplate": {
      const input = reviewParams(params);
      return workbench.get(sessionTargetFromParams(input, store));
    }
    case "saveTaskWorkbenchTemplate": {
      const input = decodeOrInvalid(() =>
        expectSaveTaskWorkbenchTemplateInput(reviewParams(params)),
      );
      await workbench.save(connection, input);
      return store.getState();
    }
    case "listWorkspaces": {
      const state = await store.getState();
      return { workspaces: state.workspaces };
    }
    case "addWorkspace": {
      const workspacePath =
        typeof params === "string"
          ? params
          : readStringValue(params, ["path", "workspacePath", "workspace"], "path");
      return store.addWorkspace(workspacePath);
    }
    case "selectWorkspace": {
      const workspaceId = readStringValue(
        params,
        ["workspaceId", "id", "workspace"],
        "workspaceId",
      );
      return store.selectWorkspace(workspaceId);
    }
    case "renameWorkspace": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const displayName = readStringValue(params, ["displayName", "name", "title"], "displayName");
      return store.renameWorkspace(workspaceId, displayName);
    }
    case "removeWorkspace": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      return store.removeWorkspace(workspaceId);
    }
    case "reorderWorkspaces": {
      const order = Array.isArray(params.order)
        ? readStringArray(params, ["order"], "order")
        : readStringArray({ values: params.order }, ["values"], "order");
      return store.reorderWorkspaces(order);
    }
    case "reorderPinnedSessions": {
      const order = readStringArray(params, ["order"], "order");
      return store.reorderPinnedSessions(order);
    }
    case "syncCurrentWorkspace":
      return store.syncCurrentWorkspace();
    case "listSessions": {
      const state = await store.getState();
      return {
        sessions: state.workspaces.flatMap((workspace) =>
          workspace.sessions.map((session) => ({
            workspaceId: workspace.id,
            ...session,
          })),
        ),
      };
    }
    case "createSession": {
      const workspaceId =
        readOptionalString(params, ["workspaceId", "id"]) ??
        store.selectedSessionRef()?.workspaceId ??
        (await store.getState()).selectedWorkspaceId;
      if (!workspaceId) throw invalidParams("workspaceId is required");
      const title = readOptionalString(params, ["title"]);
      return store.createSession({ workspaceId, title });
    }
    case "selectSession": {
      return store.selectSession(sessionTargetFromParams(params, store));
    }
    case "closeSession": {
      return store.closeSession(sessionTargetFromParams(params, store));
    }
    case "renameSession": {
      const target = sessionTargetFromParams(params, store);
      const title = readStringValue(params, ["title", "name"], "title");
      return store.renameSession(target, title);
    }
    case "archiveSession": {
      return store.archiveSession(sessionTargetFromParams(params, store));
    }
    case "unarchiveSession": {
      return store.unarchiveSession(sessionTargetFromParams(params, store));
    }
    case "markSessionRead": {
      return store.markSessionRead(sessionTargetFromParams(params, store));
    }
    case "setSessionPinned": {
      const target = sessionTargetFromParams(params, store);
      const pinned = readBoolean(params, ["pinned"], "pinned");
      return store.setSessionPinned(target, pinned);
    }
    case "startThread": {
      const rootWorkspaceId = readStringValue(
        params,
        ["rootWorkspaceId", "workspaceId"],
        "rootWorkspaceId",
      );
      const input: StartThreadInput = {
        rootWorkspaceId,
        environment: params.environment === "worktree" ? "worktree" : "local",
        ...(typeof params.prompt === "string" ? { prompt: params.prompt } : {}),
        ...(Array.isArray(params.attachments)
          ? { attachments: params.attachments as ComposerAttachment[] }
          : {}),
        ...(typeof params.provider === "string" ? { provider: params.provider } : {}),
        ...(typeof params.modelId === "string" ? { modelId: params.modelId } : {}),
        ...(typeof params.thinkingLevel === "string"
          ? { thinkingLevel: params.thinkingLevel }
          : {}),
      };
      return store.startThread(input);
    }
    case "forkThread": {
      const sourceWorkspaceId =
        readOptionalString(params, ["sourceWorkspaceId", "workspaceId"]) ??
        sessionTargetFromParams(params, store).workspaceId;
      const sourceSessionId =
        readOptionalString(params, ["sourceSessionId", "sessionId"]) ??
        sessionTargetFromParams(params, store).sessionId;
      const rootWorkspaceId =
        readOptionalString(params, ["rootWorkspaceId", "targetWorkspaceId"]) ?? sourceWorkspaceId;
      return store.forkThread({
        sourceWorkspaceId,
        sourceSessionId,
        rootWorkspaceId,
        environment: params.environment === "worktree" ? "worktree" : "local",
        ...(typeof params.sourceMessageId === "string"
          ? { sourceMessageId: params.sourceMessageId }
          : {}),
        ...(typeof params.sourceMessageIndex === "number"
          ? { sourceMessageIndex: params.sourceMessageIndex }
          : {}),
        ...(typeof params.userMessageIndex === "number"
          ? { userMessageIndex: params.userMessageIndex }
          : {}),
        ...(params.position === "before" || params.position === "at" || params.position === "after"
          ? { position: params.position }
          : {}),
      });
    }
    case "cancelCurrentRun": {
      const target = optionalSessionTarget(params, store);
      return store.cancelCurrentRun(target);
    }
    case "getSessionTree": {
      return store.getSessionTree(sessionTargetFromParams(params, store));
    }
    case "navigateSessionTree": {
      const target = sessionTargetFromParams(params, store);
      const targetId = readStringValue(params, ["targetId", "nodeId"], "targetId");
      const optionsValue = params.options;
      const options =
        typeof optionsValue === "object" && optionsValue !== null && !Array.isArray(optionsValue)
          ? (optionsValue as { summarize?: boolean; customInstructions?: string })
          : undefined;
      return store.navigateSessionTree(target, targetId, options);
    }
    case "respondToHostUiRequest": {
      const target = sessionTargetFromParams(params, store);
      const response = params.response;
      if (typeof response !== "object" || response === null) {
        throw invalidParams("response is required");
      }
      return store.respondToHostUiRequest(target, response as never);
    }
    case "sendPrompt": {
      const text = readStringValue(params, ["text", "message", "prompt", "input"], "text");
      const target = optionalSessionTarget(params, store);
      const attachments = attachmentsFromParams(params);
      const rawDeliverAs =
        params.deliverAs ??
        (typeof params.options === "object" &&
        params.options !== null &&
        !Array.isArray(params.options)
          ? (params.options as Record<string, unknown>).deliverAs
          : undefined);
      const deliverAs =
        rawDeliverAs === "steer" || rawDeliverAs === "followUp" ? rawDeliverAs : undefined;
      if (attachments !== undefined) {
        if (!target) throw invalidParams("A session target is required for attachments");
        return store.submitComposerWithAttachments(target, text, attachments, {
          ...(deliverAs ? { deliverAs } : {}),
        });
      }
      return store.submitComposer(target, text, deliverAs ? { deliverAs } : undefined);
    }
    case "steer":
    case "followUp": {
      const messageId = readOptionalString(params, ["messageId", "id"]);
      if (messageId) {
        const target = optionalSessionTarget(params, store);
        return method === "steer"
          ? store.steerQueuedComposerMessage(target, messageId)
          : store.removeQueuedComposerMessage(target, messageId);
      }
      const text = readStringValue(params, ["text", "message", "prompt", "input"], "text");
      const target = optionalSessionTarget(params, store);
      const attachments = attachmentsFromParams(params);
      const deliverAs = method === "steer" ? "steer" : "followUp";
      if (attachments !== undefined) {
        if (!target) throw invalidParams("A session target is required for attachments");
        return store.submitComposerWithAttachments(target, text, attachments, { deliverAs });
      }
      return store.submitComposer(target, text, { deliverAs });
    }
    case "getComposer": {
      const state = await store.getState();
      return {
        composerDraft: state.composerDraft,
        composerDraftSyncSource: state.composerDraftSyncSource,
        composerDraftSyncNonce: state.composerDraftSyncNonce,
        composerAttachments: state.composerAttachments,
        queuedComposerMessages: state.queuedComposerMessages,
        editingQueuedMessageId: state.editingQueuedMessageId,
      };
    }
    case "updateComposerDraft": {
      const target = optionalSessionTarget(params, store);
      const draft = readOptionalString(params, ["draft", "composerDraft", "text"]) ?? "";
      return store.updateComposerDraft(target, draft);
    }
    case "addComposerAttachments": {
      const target = optionalSessionTarget(params, store);
      const attachments = attachmentsFromParams(params) ?? [];
      return store.addComposerAttachments(target, attachments);
    }
    case "removeComposerAttachment": {
      const target = optionalSessionTarget(params, store);
      const attachmentId = readStringValue(params, ["attachmentId", "id"], "attachmentId");
      return store.removeComposerAttachment(target, attachmentId);
    }
    case "editQueuedComposerMessage": {
      const target = optionalSessionTarget(params, store);
      const messageId = readStringValue(params, ["messageId", "id"], "messageId");
      const currentDraft = readOptionalString(params, ["currentDraft", "draft"]);
      return store.editQueuedComposerMessage(target, messageId, currentDraft);
    }
    case "cancelQueuedComposerEdit": {
      return store.cancelQueuedComposerEdit(optionalSessionTarget(params, store));
    }
    case "removeQueuedComposerMessage": {
      const target = optionalSessionTarget(params, store);
      const messageId = readStringValue(params, ["messageId", "id"], "messageId");
      return store.removeQueuedComposerMessage(target, messageId);
    }
    case "steerQueuedComposerMessage": {
      const target = optionalSessionTarget(params, store);
      const messageId = readStringValue(params, ["messageId", "id"], "messageId");
      return store.steerQueuedComposerMessage(target, messageId);
    }
    case "setActiveView": {
      const view = readStringValue(params, ["view", "activeView"], "view") as AppView;
      return store.setActiveView(view);
    }
    case "setSidebarCollapsed": {
      return store.setSidebarCollapsed(
        readBoolean(params, ["collapsed", "sidebarCollapsed"], "collapsed"),
      );
    }
    case "setThreadGrouping": {
      const grouping = readStringValue(params, ["grouping", "threadGrouping"], "grouping");
      if (grouping !== "time" && grouping !== "workspace") {
        throw invalidParams("grouping must be time or workspace");
      }
      return store.setThreadGrouping(grouping);
    }
    case "setWorkspaceCollapsed": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const collapsed = readBoolean(params, ["collapsed"], "collapsed");
      return store.setWorkspaceCollapsed(workspaceId, collapsed);
    }
    case "setNotificationPreferences": {
      const nested = params.preferences ?? params.notificationPreferences;
      const preferences =
        typeof nested === "object" && nested !== null && !Array.isArray(nested)
          ? (nested as Record<string, unknown>)
          : params;
      return store.setNotificationPreferences(preferences as never);
    }
    case "setIntegratedTerminalShell": {
      const shellPath = readOptionalString(params, ["shellPath", "integratedTerminalShell"]) ?? "";
      return store.setIntegratedTerminalShell(shellPath);
    }
    case "setEnableTransparency": {
      return store.setEnableTransparency(readBoolean(params, ["enabled"], "enabled"));
    }
    case "setThemeMode": {
      const mode = readStringValue(params, ["mode", "themeMode"], "mode");
      if (mode !== "system" && mode !== "light" && mode !== "dark") {
        throw invalidParams("mode must be system, light or dark");
      }
      return store.setThemeMode(mode);
    }
    case "setThemePresetId": {
      const preset = readStringValue(params, ["presetId", "themePresetId"], "presetId");
      return store.setThemePresetId(preset as never);
    }
    case "refreshRuntime": {
      return store.refreshRuntime(readOptionalString(params, ["workspaceId", "id"]));
    }
    case "setModelSettingsScopeMode": {
      const mode = readStringValue(params, ["mode", "scopeMode"], "mode");
      if (mode !== "app-global" && mode !== "per-repo") {
        throw invalidParams("mode must be app-global or per-repo");
      }
      return store.setModelSettingsScopeMode(mode);
    }
    case "setDefaultModel": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const provider = readStringValue(params, ["provider"], "provider");
      const modelId = readStringValue(params, ["modelId", "model"], "modelId");
      return store.setDefaultModel(workspaceId, provider, modelId);
    }
    case "setDefaultThinkingLevel": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const thinkingLevel = readStringValue(params, ["thinkingLevel", "level"], "thinkingLevel");
      return store.setDefaultThinkingLevel(workspaceId, thinkingLevel as never);
    }
    case "setSessionModel": {
      const target = sessionTargetFromParams(params, store);
      const provider = readStringValue(params, ["provider"], "provider");
      const modelId = readStringValue(params, ["modelId", "model"], "modelId");
      return store.setSessionModel(target, provider, modelId);
    }
    case "setSessionThinkingLevel": {
      const target = sessionTargetFromParams(params, store);
      const thinkingLevel = readStringValue(params, ["thinkingLevel", "level"], "thinkingLevel");
      return store.setSessionThinkingLevel(target, thinkingLevel as never);
    }
    case "setEnableSkillCommands": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      return store.setEnableSkillCommands(workspaceId, readBoolean(params, ["enabled"], "enabled"));
    }
    case "setScopedModelPatterns": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const patterns = readStringArray(params, ["patterns"], "patterns");
      return store.setScopedModelPatterns(workspaceId, patterns);
    }
    case "setSkillEnabled":
    case "setExtensionEnabled": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const filePath = readStringValue(params, ["filePath", "path"], "filePath");
      const enabled = readBoolean(params, ["enabled"], "enabled");
      return method === "setSkillEnabled"
        ? store.setSkillEnabled(workspaceId, filePath, enabled)
        : store.setExtensionEnabled(workspaceId, filePath, enabled);
    }
    case "logoutProvider": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const providerId = readStringValue(params, ["providerId", "provider"], "providerId");
      return store.logoutProvider(workspaceId, providerId);
    }
    case "setProviderApiKey": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const providerId = readStringValue(params, ["providerId", "provider"], "providerId");
      const apiKey = readStringValue(params, ["apiKey", "key"], "apiKey");
      return store.setProviderApiKey(workspaceId, providerId, apiKey);
    }
    case "runExtensionAction": {
      const target = sessionTargetFromParams(params, store);
      const action = parseExtensionAction(params.action);
      if (!action) throw invalidParams("Invalid extension action");
      return runCardExtensionAction(store, extensionRuntime, target, action);
    }
    case "runExtensionCommand": {
      const target = sessionTargetFromParams(params, store);
      const command = readStringValue(params, ["command", "commandText", "text"], "command");
      return store.runExtensionCommand(target, command);
    }
    case "listExtensionViews": {
      return extensionRuntime.owner.listViews(sessionTargetFromParams(params, store));
    }
    case "openExtensionView": {
      const target = sessionTargetFromParams(params, store);
      const extensionId = readStringValue(params, ["extensionId"], "extensionId");
      const viewId = readStringValue(params, ["viewId"], "viewId");
      let connectionId = "";
      return extensionRuntime.owner
        .openConnection(
          { target, extensionId, viewId, senderId: connection.clientId },
          (message) => {
            connection.pushEvent("pi-gui:extension-view-message", { connectionId, message });
          },
        )
        .then((opened) => {
          connectionId = opened.connectionId;
          extensionRuntime.connectionOwners.set(opened.connectionId, connection.clientId);
          return opened;
        });
    }
    case "sendExtensionViewMessage": {
      const connectionId = readStringValue(params, ["connectionId"], "connectionId");
      const rawMessage = params.message;
      if (typeof rawMessage !== "object" || rawMessage === null || Array.isArray(rawMessage)) {
        throw invalidParams("message must be an object");
      }
      const message = rawMessage as Record<string, unknown>;
      if (message.type !== "host-action") {
        await extensionRuntime.owner.receive(connectionId, connection.clientId, message);
        return undefined;
      }
      const requestId = readStringValue(message, ["requestId"], "requestId");
      if (requestId.length > 200) throw invalidParams("Invalid host action request ID");
      extensionRuntime.owner.getConnectionContext(connectionId, connection.clientId);
      let pending = extensionRuntime.pendingActions.get(connectionId);
      if (!pending) {
        pending = new Set();
        extensionRuntime.pendingActions.set(connectionId, pending);
      }
      if (pending.has(requestId) || pending.size >= 32) {
        connection.pushEvent("pi-gui:extension-view-message", {
          connectionId,
          message: {
            type: "host-action-result",
            requestId,
            ok: false,
            error: "Too many pending desktop actions. Wait for the current actions to finish.",
          },
        });
        return undefined;
      }
      pending.add(requestId);
      let result: {
        type: "host-action-result";
        requestId: string;
        ok: boolean;
        error?: string;
      };
      try {
        await extensionRuntime.owner.invokeHostAction(
          connectionId,
          connection.clientId,
          parseDesktopHostAction(message.action),
        );
        result = { type: "host-action-result", requestId, ok: true };
      } catch (error) {
        result = {
          type: "host-action-result",
          requestId,
          ok: false,
          error: error instanceof Error ? error.message : "Extension action failed",
        };
      }
      pending.delete(requestId);
      if (pending.size === 0) extensionRuntime.pendingActions.delete(connectionId);
      connection.pushEvent("pi-gui:extension-view-message", {
        connectionId,
        message: result,
      });
      return undefined;
    }
    case "closeExtensionView": {
      const connectionId = readStringValue(params, ["connectionId", "value", "id"], "connectionId");
      extensionRuntime.owner.closeConnection(connectionId, connection.clientId);
      extensionRuntime.connectionOwners.delete(connectionId);
      extensionRuntime.pendingActions.delete(connectionId);
      return undefined;
    }
    case "getExtensionViewDocument": {
      const connectionId = readStringValue(params, ["connectionId"], "connectionId");
      return extensionRuntime.owner.getDocument(connectionId, connection.clientId);
    }
    case "getExtensionViewAsset": {
      const connectionId = readStringValue(params, ["connectionId"], "connectionId");
      const assetPath = readStringValue(params, ["path", "assetPath"], "path");
      return extensionRuntime.owner.getAsset(connectionId, connection.clientId, assetPath);
    }
    case "createWorktree": {
      const input =
        typeof params.input === "object" && params.input !== null
          ? (params.input as Record<string, unknown>)
          : params;
      return store.createWorktree({
        workspaceId: readStringValue(input, ["workspaceId", "id"], "workspaceId"),
        ...(typeof input.fromSessionWorkspaceId === "string"
          ? { fromSessionWorkspaceId: input.fromSessionWorkspaceId }
          : {}),
        ...(typeof input.fromSessionId === "string" ? { fromSessionId: input.fromSessionId } : {}),
      });
    }
    case "removeWorktree": {
      const input =
        typeof params.input === "object" && params.input !== null
          ? (params.input as Record<string, unknown>)
          : params;
      return store.removeWorktree({
        workspaceId: readStringValue(input, ["workspaceId", "id"], "workspaceId"),
        worktreeId: readStringValue(input, ["worktreeId", "path"], "worktreeId"),
      });
    }
    case "listWorktrees": {
      const workspaceId = readOptionalString(params, ["workspaceId", "id"]);
      return store.listWorktrees(workspaceId);
    }
    case "listWorkspaceFiles": {
      const workspaceId = readStringValue(
        params,
        ["workspaceId", "id", "workspace"],
        "workspaceId",
      );
      const rawOptions =
        "options" in params
          ? params.options
          : "force" in params
            ? { force: params.force }
            : undefined;
      const options =
        rawOptions === undefined
          ? undefined
          : decodeOrInvalid(() => expectWorkspaceFileListOptions(rawOptions));
      return store.listWorkspaceFiles(workspaceId, options ?? undefined);
    }
    case "readWorkspaceFile": {
      return store.readWorkspaceFile(
        readStringValue(params, ["workspaceId", "id", "workspace"], "workspaceId"),
        readStringValue(params, ["filePath", "path", "file"], "filePath"),
      );
    }
    case "getChangedFiles": {
      return store.getChangedFiles(
        readStringValue(params, ["workspaceId", "id", "workspace"], "workspaceId"),
      );
    }
    case "getFileDiff": {
      return store.getFileDiff(
        readStringValue(params, ["workspaceId", "id", "workspace"], "workspaceId"),
        readStringValue(params, ["filePath", "path", "file"], "filePath"),
      );
    }
    case "stageFile": {
      const options =
        typeof params.options === "object" &&
        params.options !== null &&
        !Array.isArray(params.options)
          ? (params.options as Record<string, unknown>)
          : undefined;
      const sourcePath =
        readOptionalString(params, ["sourcePath", "stagingSourcePath", "stagingSource"]) ??
        (options
          ? readOptionalString(options, ["sourcePath", "stagingSourcePath", "stagingSource"])
          : undefined);
      await store.stageFile(
        readStringValue(params, ["workspaceId", "id", "workspace"], "workspaceId"),
        readStringValue(params, ["filePath", "path", "file"], "filePath"),
        sourcePath === undefined ? {} : { sourcePath },
      );
      return undefined;
    }
    case "getTurnChanges": {
      const input = decodeOrInvalid(() => decodeTurnChangesInput(reviewParams(params)));
      return store.getTurnChanges(input);
    }
    case "getReview": {
      const input = decodeOrInvalid(() => decodeGetReviewInput(reviewParams(params)));
      return store.getReview(input);
    }
    case "getReviewFile": {
      const input = decodeOrInvalid(() => decodeReviewFileInput(reviewParams(params)));
      return store.getReviewFile(input);
    }
    case "setReviewFileReviewed": {
      const input = decodeOrInvalid(() => decodeSetReviewFileReviewedInput(reviewParams(params)));
      return store.setReviewFileReviewed(input);
    }
    case "changeReviewFileStage": {
      const input = decodeOrInvalid(() => decodeChangeReviewFileStageInput(reviewParams(params)));
      return store.changeReviewFileStage(input);
    }
    case "sendChildThreadFollowUp": {
      const input =
        typeof params.input === "object" && params.input !== null
          ? (params.input as Record<string, unknown>)
          : params;
      return store.sendChildThreadFollowUp({
        childThreadId: readStringValue(input, ["childThreadId", "threadId"], "childThreadId"),
        text: readStringValue(input, ["text", "message", "prompt"], "text"),
      });
    }
    case "setChildSupervisionLoop": {
      const input =
        typeof params.input === "object" && params.input !== null
          ? (params.input as Record<string, unknown>)
          : params;
      const gate = readStringValue(input, ["gate"], "gate");
      if (gate !== "continue" && gate !== "stop") {
        throw invalidParams("gate must be continue or stop");
      }
      return store.setChildSupervisionLoop({
        childThreadId: readStringValue(input, ["childThreadId", "threadId"], "childThreadId"),
        gate,
      });
    }
    case "createScheduledTask": {
      const input =
        typeof params.input === "object" && params.input !== null
          ? (params.input as Record<string, unknown>)
          : params;
      return store.createScheduledTask(input as never);
    }
    case "updateScheduledTask": {
      const id = readStringValue(params, ["id", "taskId"], "taskId");
      const patch = params.patch ?? params.input ?? params;
      if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
        throw invalidParams("patch must be an object");
      }
      return store.updateScheduledTask(id, patch as never);
    }
    case "deleteScheduledTask": {
      return store.deleteScheduledTask(readStringValue(params, ["id", "taskId"], "taskId"));
    }
    case "beginScheduledTaskInterview":
      return store.beginScheduledTaskInterview();
    case "listCustomProviders":
      return store.listCustomProviders();
    case "setCustomProvider": {
      const config =
        typeof params.config === "object" && params.config !== null ? params.config : params;
      return store.setCustomProvider(
        readStringValue(params, ["workspaceId", "id"], "workspaceId"),
        config as never,
      );
    }
    case "deleteCustomProvider": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const providerId = readStringValue(params, ["providerId", "provider"], "providerId");
      return store.deleteCustomProvider(workspaceId, providerId);
    }
    case "listMcpServers": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      return store.listMcpServers(workspaceId);
    }
    case "addMcpServer": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const server = params.server ?? params.input ?? params;
      if (typeof server !== "object" || server === null || Array.isArray(server)) {
        throw invalidParams("server must be an object");
      }
      return store.addMcpServer(workspaceId, server as never);
    }
    case "removeMcpServer": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const name = readStringValue(params, ["name", "serverName"], "name");
      return store.removeMcpServer(workspaceId, name);
    }
    case "setMcpServerEnabled": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      const scope = readStringValue(params, ["scope"], "scope");
      if (scope !== "global" && scope !== "project") {
        throw invalidParams("scope must be global or project");
      }
      const name = readStringValue(params, ["name", "serverName"], "name");
      const enabled = readBoolean(params, ["enabled"], "enabled");
      return store.setMcpServerEnabled(workspaceId, scope, name, enabled);
    }
    case "setCodemodeAlwaysOn": {
      const workspaceId = readStringValue(params, ["workspaceId", "id"], "workspaceId");
      return store.setCodemodeAlwaysOn(
        workspaceId,
        readBoolean(params, ["alwaysOn", "enabled"], "alwaysOn"),
      );
    }
    case "ensureTerminalPanel": {
      const workspaceId = readTerminalString(
        params,
        ["workspaceId", "id", "workspace"],
        "workspaceId",
      );
      const terminalScopeId = readTerminalString(
        params,
        ["terminalScopeId", "scopeId", "scope"],
        "terminalScopeId",
      );
      return terminalService.ensurePanel(
        connection,
        workspaceId,
        terminalScopeId,
        readTerminalSize(params, false),
      );
    }
    case "createTerminalSession": {
      const workspaceId = readTerminalString(
        params,
        ["workspaceId", "id", "workspace"],
        "workspaceId",
      );
      const terminalScopeId = readTerminalString(
        params,
        ["terminalScopeId", "scopeId", "scope"],
        "terminalScopeId",
      );
      return terminalService.createSession(
        connection,
        workspaceId,
        terminalScopeId,
        readTerminalSize(params, false),
      );
    }
    case "setActiveTerminalSession": {
      const workspaceId = readTerminalString(
        params,
        ["workspaceId", "id", "workspace"],
        "workspaceId",
      );
      const terminalScopeId = readTerminalString(
        params,
        ["terminalScopeId", "scopeId", "scope"],
        "terminalScopeId",
      );
      const terminalId = readTerminalString(
        params,
        ["terminalId", "terminalSessionId"],
        "terminalId",
      );
      return terminalService.setActiveSession(connection, workspaceId, terminalScopeId, terminalId);
    }
    case "writeTerminal": {
      const terminalId = readTerminalString(
        params,
        ["terminalId", "terminalSessionId", "id"],
        "terminalId",
      );
      const data = params.data;
      if (typeof data !== "string") throw invalidParams("data must be a string");
      if (data.length > MAX_WRITE_LENGTH) {
        throw invalidParams(`Terminal write exceeds ${MAX_WRITE_LENGTH} characters`);
      }
      terminalService.write(connection, terminalId, data);
      return undefined;
    }
    case "resizeTerminal": {
      const terminalId = readTerminalString(
        params,
        ["terminalId", "terminalSessionId", "id"],
        "terminalId",
      );
      const size = readTerminalSize(params, true);
      if (!size?.cols || !size.rows) throw invalidParams("size is required");
      terminalService.resize(connection, terminalId, { cols: size.cols, rows: size.rows });
      return undefined;
    }
    case "restartTerminalSession": {
      const terminalId = readTerminalString(
        params,
        ["terminalId", "terminalSessionId", "id"],
        "terminalId",
      );
      return terminalService.restart(connection, terminalId, readTerminalSize(params, false));
    }
    case "closeTerminalSession": {
      const terminalId = readTerminalString(
        params,
        ["terminalId", "terminalSessionId", "id"],
        "terminalId",
      );
      return terminalService.close(connection, terminalId);
    }
    case "setTerminalTitle": {
      const terminalId = readTerminalString(
        params,
        ["terminalId", "terminalSessionId", "id"],
        "terminalId",
      );
      const title = readTerminalString(params, ["title"], "title", true);
      terminalService.setTitle(connection, terminalId, title);
      return undefined;
    }
    case "terminalSetFocused": {
      if (params.focused !== undefined && typeof params.focused !== "boolean") {
        throw invalidParams("focused must be a boolean");
      }
      return undefined;
    }
    default:
      throw new RpcFailure(JSON_RPC_ERRORS.methodNotFound, "Method not found");
  }
}

async function handleRequest(
  message: Record<string, unknown>,
  store: PiCoreStore,
  connection: ClientConnection,
  terminalService: TerminalService,
  workbench: WorkbenchRequests,
  extensionRuntime: ExtensionHostRuntime,
): Promise<Record<string, unknown> | undefined> {
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const rawId = message.id;
  const id: JsonRpcId =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return errorResponse(id, JSON_RPC_ERRORS.invalidRequest, "Invalid Request");
  }
  const respond = (result: unknown) => (hasId ? { jsonrpc: "2.0", id, result } : undefined);
  const fail = (code: number, text: string, data?: unknown) =>
    hasId ? errorResponse(id, code, text, data) : undefined;

  const method = message.method;
  if (method === "ping" || method === "app:ping") {
    return respond({ pong: true });
  }
  if (method === "hello" || method === "pi-gui:handshake") {
    const protocolVersion = readProtocolVersion(message.params);
    if (protocolVersion === undefined) {
      return fail(JSON_RPC_ERRORS.invalidParams, "Invalid params");
    }
    if (protocolVersion !== PROTOCOL_VERSION) {
      return fail(JSON_RPC_ERRORS.versionNotSupported, "Unsupported protocol version", {
        supported: PROTOCOL_VERSION,
      });
    }
    return respond({
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: CORE_VERSION,
      maxMessageBytes: MAX_MESSAGE_BYTES,
      capabilities: [],
    });
  }

  try {
    const paramsInput = message.params;
    const params =
      typeof paramsInput === "string"
        ? ({ value: paramsInput } as Record<string, unknown>)
        : paramsObject(paramsInput);
    const normalized =
      method === "createSession" &&
      (typeof params.terminalScopeId === "string" ||
        typeof params.scopeId === "string" ||
        typeof params.scope === "string")
        ? "createTerminalSession"
        : methodFor(method);
    const result = await dispatch(
      normalized,
      params,
      store,
      connection,
      hasId,
      terminalService,
      workbench,
      extensionRuntime,
    );
    if (!hasId) return undefined;
    return respond(result);
  } catch (error) {
    if (error instanceof RpcFailure) {
      return fail(error.code, error.message, error.data);
    }
    const text = error instanceof Error ? error.message : String(error);
    return fail(-32000, text);
  }
}

async function loadDefaultExtensionHostAssets(): Promise<
  Readonly<Record<string, DesktopExtensionHostAsset>>
> {
  try {
    const require = createRequire(import.meta.url);
    const bridgePath = require.resolve("@pi-gui/extension-ui/frame-bridge");
    const body = await readFile(bridgePath, "utf8");
    return { "frame-bridge.js": { body, contentType: "text/javascript; charset=utf-8" } };
  } catch (error) {
    console.error("[pi-core] extension frame bridge unavailable", error);
    return {};
  }
}

export async function startPiCoreServer(
  options: StartPiCoreServerOptions = {},
): Promise<PiCoreServer> {
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? resolveSocketPath(env);
  const dataDir = resolvePiCoreDataDir({ dataDir: options.dataDir }, env);
  const secureExistingDirectory = options.socketPath === undefined && !env.PI_CORE_SOCKET?.trim();
  await prepareSocketPath(socketPath, secureExistingDirectory);

  const hostAssets = options.extensionHostAssets ?? (await loadDefaultExtensionHostAssets());
  const openExternal = options.openExternal ?? ((url: string) => openExternalUrl(url, { env }));
  const connectionsByClientId = new Map<number, ClientConnection>();
  const connections = new Set<ClientConnection>();
  let store: PiCoreStore;
  let extensionRuntime: ExtensionHostRuntime;
  const extensionHost = new DesktopExtensionViewOwner({
    frameDocument: extensionFrameDocument,
    hostAssets,
    onHostAction: async (context) => {
      const connection = connectionsByClientId.get(context.senderId);
      if (!connection) throw new Error("The requesting window is closed");
      await performExtensionViewHostAction(
        serverExtensionHostActionHost(store, extensionRuntime, connection, context),
        context,
      );
    },
    onDiagnostic: (target, source, message) => {
      console.error("[pi-core][extension-view]", target.sessionId, source, message);
    },
  });
  const unsubscribeExtensionCatalog = extensionHost.subscribe((target) => {
    const views = extensionHost.listViews(target);
    for (const connection of connections) {
      connection.pushEvent("pi-gui:extension-view-catalog-changed", { target, views });
    }
  });
  const providedDesktopExtensions = options.driverOptions?.desktopExtensions;
  const desktopExtensions: PiDesktopExtensionObserver | undefined = options.store
    ? undefined
    : {
        onChanged: (runtime: PiDesktopExtensionRuntime) => {
          void extensionHost.replaceRuntime(runtime).catch((error: unknown) => {
            console.error("[pi-core] extension runtime update failed", error);
          });
          return providedDesktopExtensions?.onChanged(runtime);
        },
        onInvalidated: (runtime) => {
          void extensionHost
            .invalidateRuntime(runtime.target, runtime.generation)
            .catch((error: unknown) => {
              console.error("[pi-core] extension runtime invalidation failed", error);
            });
          return providedDesktopExtensions?.onInvalidated(runtime);
        },
      };
  store =
    options.store ??
    new PiCoreStore({
      dataDir,
      env,
      ...(options.initialWorkspacePaths
        ? { initialWorkspacePaths: options.initialWorkspacePaths }
        : {}),
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options.checkpointStore ? { checkpointStore: options.checkpointStore } : {}),
      ...(options.driverOptions || desktopExtensions
        ? {
            driverOptions: {
              ...(options.driverOptions ?? {}),
              ...(desktopExtensions ? { desktopExtensions } : {}),
            },
          }
        : {}),
    });
  extensionRuntime = {
    owner: extensionHost,
    pendingActions: new Map(),
    connectionOwners: new Map(),
    openExternal,
  };
  await store.initialize();
  const notificationSessionEvents = new Set([
    "runCompleted",
    "runFailed",
    "hostUiRequest",
    "sessionClosed",
  ]);
  const unsubscribeSessionEvents = store.subscribeToSessionEvents((event) => {
    if (!notificationSessionEvents.has(event.type)) return;
    for (const connection of connections) {
      connection.pushEvent("pi-gui:session-event", event);
    }
  });
  const workbench = new WorkbenchRequests(store);
  const terminalService = new TerminalService({
    getWorkspacePath: (workspaceId) => store.getWorkspacePath(workspaceId),
    getIntegratedTerminalShell: () => store.snapshot().integratedTerminalShell,
    isPackaged: false,
  });
  let nextClientId = 1;

  const rawSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    rawSockets.add(socket);
    socket.once("close", () => rawSockets.delete(socket));
    const clientId = nextClientId++;
    let connection: ClientConnection | undefined;
    connection = new ClientConnection(socket, store, clientId, terminalService, () => {
      if (connection) {
        closeClientExtensionViews(extensionRuntime, clientId);
        connectionsByClientId.delete(clientId);
        workbench.resetRenderer(connection);
        terminalService.disposeClient(clientId);
        connections.delete(connection);
      }
    });
    connections.add(connection);
    connectionsByClientId.set(clientId, connection);

    const send = (message: Record<string, unknown>): void => connection?.sendResponse(message);
    const processLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        send(errorResponse(null, JSON_RPC_ERRORS.parseError, "Parse error"));
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        send(errorResponse(null, JSON_RPC_ERRORS.invalidRequest, "Invalid Request"));
        return;
      }
      void handleRequest(
        parsed as Record<string, unknown>,
        store,
        connection!,
        terminalService,
        workbench,
        extensionRuntime,
      )
        .then((response) => {
          if (response !== undefined) send(response);
        })
        .catch((error: unknown) => {
          console.error("[pi-core] request handling failed", error);
        });
    };

    const decoder = new NdjsonDecoder(MAX_MESSAGE_BYTES, processLine, () => {
      send(
        errorResponse(null, JSON_RPC_ERRORS.messageTooLarge, "Message too large", {
          maxMessageBytes: MAX_MESSAGE_BYTES,
        }),
      );
      connection?.endAfterFlush();
    });

    socket.on("data", (chunk: Buffer) => decoder.push(chunk));
  });

  const previousUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(socketPath);
    });
  } finally {
    process.umask(previousUmask);
  }
  await chmod(socketPath, 0o600);
  server.on("error", (error: Error) => {
    console.error(`[pi-core server error] ${error.message}`);
  });

  let closed = false;
  return {
    socketPath,
    dataDir,
    store,
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      terminalService.dispose();
      unsubscribeExtensionCatalog();
      unsubscribeSessionEvents();
      connections.clear();
      connectionsByClientId.clear();
      extensionRuntime.pendingActions.clear();
      extensionRuntime.connectionOwners.clear();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          removeSocketFile(socketPath);
          const disposal = extensionHost.dispose().catch((extensionError: unknown) => {
            console.error("[pi-core] extension host dispose failed", extensionError);
          });
          const storeClose = store.close().catch((storeError: unknown) => {
            console.error("[pi-core] store close failed", storeError);
          });
          Promise.allSettled([disposal, storeClose]).then(
            () => {
              if (error) reject(error);
              else resolve();
            },
            (settleError: unknown) => reject(settleError),
          );
        });
        for (const socket of rawSockets) socket.destroy();
      });
    },
  };
}

export function resolveDataDir(
  options: { readonly dataDir?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolvePiCoreDataDir(options, env);
}
