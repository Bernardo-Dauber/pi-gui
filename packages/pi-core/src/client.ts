import type { WorktreeCatalogSnapshot } from "@pi-gui/catalogs";
import net from "node:net";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type {
  CreateWorktreeInput,
  DesktopAppState,
  ForkThreadInput,
  RemoveWorktreeInput,
  SendChildThreadFollowUpInput,
  SessionExtensionUiUpdate,
  SetChildSupervisionLoopInput,
  StartThreadInput,
  WorkspaceRecord,
} from "./contracts/desktop-state.js";
import type {
  ExtensionActionEffect,
  ExtensionActionRequest,
} from "./contracts/extension-actions.js";
import type {
  DesktopExtensionViewInfo,
  ExtensionViewAssetResult,
  ExtensionViewCatalogChange,
  ExtensionViewConnection,
  ExtensionViewDocumentResult,
  ExtensionViewMessage,
  ExtensionViewOpenFile,
  OpenExtensionViewInput,
} from "./contracts/extension-views.js";
import type {
  CreateScheduledTaskInput,
  UpdateScheduledTaskInput,
} from "./contracts/scheduled-tasks.js";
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
} from "./contracts/review.js";
import type { ChangedFilesResult, WorkspaceFilePreview } from "./contracts/workspace-files.js";
import type {
  TerminalDataEvent,
  TerminalErrorEvent,
  TerminalExitEvent,
  TerminalPanelSnapshot,
  TerminalSize,
} from "./contracts/terminal.js";
import type {
  SaveTaskWorkbenchTemplateInput,
  TaskWorkbenchTemplate,
} from "./contracts/workbench.js";
import { JSON_RPC_ERRORS, MAX_MESSAGE_BYTES, NdjsonDecoder, PROTOCOL_VERSION } from "./protocol.js";

export interface HelloResult {
  protocolVersion: number;
  coreVersion: string;
  maxMessageBytes: number;
  capabilities: string[];
}

export interface PingResult {
  pong: boolean;
}

export interface JsonRpcNotification<T = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: T;
}

export type NotificationListener = (notification: JsonRpcNotification) => void;
export type MethodNotificationListener<T = unknown> = (params: T) => void;

export class JsonRpcClientError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcClientError";
    this.code = code;
    this.data = data;
  }
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class PiCoreClient {
  private readonly socket: net.Socket;
  private readonly decoder: NdjsonDecoder;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly writeQueue: string[] = [];
  private writing = false;
  private closed = false;
  private readonly notificationListeners = new Set<NotificationListener>();
  private readonly methodListeners = new Map<string, Set<MethodNotificationListener>>();

  static connect(socketPath: string): Promise<PiCoreClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      const onError = (error: Error): void => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        resolve(new PiCoreClient(socket));
      });
    });
  }

  private constructor(socket: net.Socket) {
    this.socket = socket;
    this.decoder = new NdjsonDecoder(
      MAX_MESSAGE_BYTES,
      (line) => this.handleLine(line),
      () => {
        this.failPending(new Error("pi-core message exceeds maximum size"));
        socket.destroy();
      },
    );
    socket.on("data", (chunk: Buffer) => this.decoder.push(chunk));
    socket.on("error", (error: Error) => this.failPending(error));
    socket.on("close", () => {
      this.closed = true;
      this.writeQueue.length = 0;
      this.failPending(new Error("pi-core connection closed"));
    });
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new Error("pi-core connection closed"));
    }
    const id = this.nextId++;
    const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(message);
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error("Failed to encode request"));
    }
    if (encoded === undefined) return Promise.reject(new Error("Failed to encode request"));
    const frame = `${encoded}\n`;
    if (Buffer.byteLength(frame, "utf8") > MAX_MESSAGE_BYTES) {
      return Promise.reject(
        new JsonRpcClientError(JSON_RPC_ERRORS.messageTooLarge, "Message too large"),
      );
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writeQueue.push(frame);
      this.flushWrites();
    });
  }

  onNotification(listener: NotificationListener): () => void;
  onNotification<T = unknown>(method: string, listener: MethodNotificationListener<T>): () => void;
  onNotification<T = unknown>(
    methodOrListener: string | NotificationListener,
    listener?: MethodNotificationListener<T>,
  ): () => void {
    if (typeof methodOrListener === "function") {
      this.notificationListeners.add(methodOrListener);
      return () => {
        this.notificationListeners.delete(methodOrListener);
      };
    }
    if (!listener) throw new Error("Notification listener is required");
    const method = canonicalNotificationMethod(methodOrListener);
    let listeners = this.methodListeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.methodListeners.set(method, listeners);
    }
    const typed = listener as MethodNotificationListener;
    listeners.add(typed);
    return () => {
      listeners?.delete(typed);
      if (listeners?.size === 0) this.methodListeners.delete(method);
    };
  }

  on<T = unknown>(method: string, listener: MethodNotificationListener<T>): () => void {
    return this.onNotification(method, listener);
  }

  onStateChanged<T = unknown>(listener: MethodNotificationListener<T>): () => void {
    return this.onNotification("stateChanged", listener);
  }

  onSelectedTranscriptChanged<T = unknown>(listener: MethodNotificationListener<T>): () => void {
    return this.onNotification("selectedTranscriptChanged", listener);
  }

  onTerminalData(listener: MethodNotificationListener<TerminalDataEvent>): () => void {
    return this.onNotification("pi-gui:terminal-data", listener);
  }

  onTerminalExit(listener: MethodNotificationListener<TerminalExitEvent>): () => void {
    return this.onNotification("pi-gui:terminal-exit", listener);
  }

  onTerminalError(listener: MethodNotificationListener<TerminalErrorEvent>): () => void {
    return this.onNotification("pi-gui:terminal-error", listener);
  }

  onExtensionViewMessage(listener: MethodNotificationListener<ExtensionViewMessage>): () => void {
    return this.onNotification("pi-gui:extension-view-message", listener);
  }

  onExtensionViewCatalogChanged(
    listener: MethodNotificationListener<ExtensionViewCatalogChange>,
  ): () => void {
    return this.onNotification("pi-gui:extension-view-catalog-changed", listener);
  }

  onExtensionUiChanged(listener: MethodNotificationListener<SessionExtensionUiUpdate>): () => void {
    return this.onNotification("pi-gui:extension-ui-changed", listener);
  }

  onExtensionViewOpenFile(listener: MethodNotificationListener<ExtensionViewOpenFile>): () => void {
    return this.onNotification("pi-gui:extension-view-open-file", listener);
  }

  async hello(protocolVersion = PROTOCOL_VERSION): Promise<HelloResult> {
    const result = await this.request("hello", { protocolVersion });
    return result as HelloResult;
  }

  async ping(): Promise<PingResult> {
    const result = await this.request("ping");
    return result as PingResult;
  }

  async addWorkspace(path: string): Promise<DesktopAppState> {
    return (await this.request("pi-gui:add-workspace-path", { path })) as DesktopAppState;
  }

  async listWorkspaces(): Promise<{ readonly workspaces: readonly WorkspaceRecord[] }> {
    return (await this.request("pi-gui:list-workspaces")) as {
      readonly workspaces: readonly WorkspaceRecord[];
    };
  }

  async selectWorkspace(workspaceId: string): Promise<DesktopAppState> {
    return (await this.request("pi-gui:select-workspace", { workspaceId })) as DesktopAppState;
  }

  async renameWorkspace(workspaceId: string, displayName: string): Promise<DesktopAppState> {
    return (await this.request("pi-gui:rename-workspace", {
      workspaceId,
      displayName,
    })) as DesktopAppState;
  }

  async removeWorkspace(workspaceId: string): Promise<DesktopAppState> {
    return (await this.request("pi-gui:remove-workspace", { workspaceId })) as DesktopAppState;
  }

  async reorderWorkspaces(order: readonly string[]): Promise<DesktopAppState> {
    return (await this.request("pi-gui:reorder-workspaces", { order })) as DesktopAppState;
  }

  async syncCurrentWorkspace(): Promise<DesktopAppState> {
    return (await this.request("pi-gui:sync-current-workspace")) as DesktopAppState;
  }

  async createWorktree(input: CreateWorktreeInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:create-worktree", { input })) as DesktopAppState;
  }

  async removeWorktree(input: RemoveWorktreeInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:remove-worktree", { input })) as DesktopAppState;
  }

  async listWorktrees(workspaceId?: string): Promise<WorktreeCatalogSnapshot> {
    return (await this.request(
      "pi-gui:list-worktrees",
      workspaceId === undefined ? undefined : { workspaceId },
    )) as WorktreeCatalogSnapshot;
  }

  async listWorkspaceFiles(
    workspaceId: string,
    options?: { readonly force?: boolean },
  ): Promise<string[]> {
    return (await this.request("pi-gui:list-workspace-files", {
      workspaceId,
      ...(options === undefined ? {} : { options }),
    })) as string[];
  }

  async readWorkspaceFile(workspaceId: string, filePath: string): Promise<WorkspaceFilePreview> {
    return (await this.request("pi-gui:read-workspace-file", {
      workspaceId,
      filePath,
    })) as WorkspaceFilePreview;
  }

  async getChangedFiles(workspaceId: string): Promise<ChangedFilesResult> {
    return (await this.request("pi-gui:get-changed-files", {
      workspaceId,
    })) as ChangedFilesResult;
  }

  async getFileDiff(workspaceId: string, filePath: string): Promise<string> {
    return (await this.request("pi-gui:get-file-diff", {
      workspaceId,
      filePath,
    })) as string;
  }

  async stageFile(workspaceId: string, filePath: string, sourcePath?: string): Promise<void> {
    await this.request("pi-gui:stage-file", {
      workspaceId,
      filePath,
      ...(sourcePath === undefined ? {} : { sourcePath }),
    });
  }

  async getTaskWorkbenchTemplate(target: {
    readonly workspaceId: string;
    readonly sessionId: string;
  }): Promise<TaskWorkbenchTemplate | null> {
    return (await this.request("pi-gui:get-task-workbench-template", {
      target,
    })) as TaskWorkbenchTemplate | null;
  }

  async saveTaskWorkbenchTemplate(input: SaveTaskWorkbenchTemplateInput): Promise<void> {
    await this.request("pi-gui:save-task-workbench-template", input);
  }

  async getTurnChanges(input: TurnChangesInput): Promise<TurnChangesResult> {
    return (await this.request("pi-gui:get-turn-changes", input)) as TurnChangesResult;
  }

  async getReview(input: GetReviewInput): Promise<ReviewResult> {
    return (await this.request("pi-gui:get-review", input)) as ReviewResult;
  }

  async getReviewFile(input: ReviewFileInput): Promise<ReviewFileResult> {
    return (await this.request("pi-gui:get-review-file", input)) as ReviewFileResult;
  }

  async setReviewFileReviewed(
    input: SetReviewFileReviewedInput,
  ): Promise<SetReviewFileReviewedResult> {
    return (await this.request(
      "pi-gui:set-review-file-reviewed",
      input,
    )) as SetReviewFileReviewedResult;
  }

  async changeReviewFileStage(
    input: ChangeReviewFileStageInput,
  ): Promise<ChangeReviewFileStageResult> {
    return (await this.request(
      "pi-gui:change-review-file-stage",
      input,
    )) as ChangeReviewFileStageResult;
  }

  async ensureTerminalPanel(
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): Promise<TerminalPanelSnapshot> {
    return (await this.request("pi-gui:terminal-ensure-panel", {
      workspaceId,
      terminalScopeId,
      ...(size === undefined ? {} : { size }),
    })) as TerminalPanelSnapshot;
  }

  async createTerminalSession(
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): Promise<TerminalPanelSnapshot> {
    return (await this.request("pi-gui:terminal-create-session", {
      workspaceId,
      terminalScopeId,
      ...(size === undefined ? {} : { size }),
    })) as TerminalPanelSnapshot;
  }

  async setActiveTerminalSession(
    workspaceId: string,
    terminalScopeId: string,
    terminalId: string,
  ): Promise<TerminalPanelSnapshot> {
    return (await this.request("pi-gui:terminal-set-active-session", {
      workspaceId,
      terminalScopeId,
      terminalId,
    })) as TerminalPanelSnapshot;
  }

  async writeTerminal(terminalId: string, data: string): Promise<void> {
    await this.request("pi-gui:terminal-write", { terminalId, data });
  }

  async resizeTerminal(terminalId: string, size: TerminalSize): Promise<void> {
    await this.request("pi-gui:terminal-resize", { terminalId, size });
  }

  async restartTerminalSession(
    terminalId: string,
    size?: Partial<TerminalSize>,
  ): Promise<TerminalPanelSnapshot> {
    return (await this.request("pi-gui:terminal-restart-session", {
      terminalId,
      ...(size === undefined ? {} : { size }),
    })) as TerminalPanelSnapshot;
  }

  async closeTerminalSession(terminalId: string): Promise<TerminalPanelSnapshot | null> {
    return (await this.request("pi-gui:terminal-close-session", {
      terminalId,
    })) as TerminalPanelSnapshot | null;
  }

  async setTerminalTitle(terminalId: string, title: string): Promise<void> {
    await this.request("pi-gui:terminal-set-title", { terminalId, title });
  }

  async ensurePanel(
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): Promise<TerminalPanelSnapshot> {
    return this.ensureTerminalPanel(workspaceId, terminalScopeId, size);
  }

  async createSession(
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): Promise<TerminalPanelSnapshot> {
    return this.createTerminalSession(workspaceId, terminalScopeId, size);
  }

  async setActiveSession(
    workspaceId: string,
    terminalScopeId: string,
    terminalId: string,
  ): Promise<TerminalPanelSnapshot> {
    return this.setActiveTerminalSession(workspaceId, terminalScopeId, terminalId);
  }

  async write(terminalId: string, data: string): Promise<void> {
    await this.writeTerminal(terminalId, data);
  }

  async resize(terminalId: string, size: TerminalSize): Promise<void> {
    await this.resizeTerminal(terminalId, size);
  }

  async restart(terminalId: string, size?: Partial<TerminalSize>): Promise<TerminalPanelSnapshot> {
    return this.restartTerminalSession(terminalId, size);
  }

  async setTitle(terminalId: string, title: string): Promise<void> {
    await this.setTerminalTitle(terminalId, title);
  }

  async setExtensionEnabled(
    workspaceId: string,
    filePath: string,
    enabled: boolean,
  ): Promise<DesktopAppState> {
    return (await this.request("pi-gui:set-extension-enabled", {
      workspaceId,
      filePath,
      enabled,
    })) as DesktopAppState;
  }

  async createScheduledTask(input: CreateScheduledTaskInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:create-scheduled-task", { input })) as DesktopAppState;
  }

  async updateScheduledTask(id: string, patch: UpdateScheduledTaskInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:update-scheduled-task", { id, patch })) as DesktopAppState;
  }

  async deleteScheduledTask(id: string): Promise<DesktopAppState> {
    return (await this.request("pi-gui:delete-scheduled-task", { id })) as DesktopAppState;
  }

  async beginScheduledTaskInterview(): Promise<DesktopAppState> {
    return (await this.request("pi-gui:begin-scheduled-task-interview")) as DesktopAppState;
  }

  async startThread(input: StartThreadInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:start-thread", input)) as DesktopAppState;
  }

  async forkThread(input: ForkThreadInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:fork-thread", input)) as DesktopAppState;
  }

  async sendChildThreadFollowUp(input: SendChildThreadFollowUpInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:send-child-thread-follow-up", {
      input,
    })) as DesktopAppState;
  }

  async setChildSupervisionLoop(input: SetChildSupervisionLoopInput): Promise<DesktopAppState> {
    return (await this.request("pi-gui:set-child-supervision-loop", {
      input,
    })) as DesktopAppState;
  }

  async listExtensionViews(target: SessionRef): Promise<readonly DesktopExtensionViewInfo[]> {
    return (await this.request("pi-gui:list-extension-views", {
      target,
    })) as readonly DesktopExtensionViewInfo[];
  }

  async openExtensionView(input: OpenExtensionViewInput): Promise<ExtensionViewConnection> {
    return (await this.request("pi-gui:open-extension-view", input)) as ExtensionViewConnection;
  }

  async sendExtensionViewMessage(input: ExtensionViewMessage): Promise<void> {
    await this.request("pi-gui:send-extension-view-message", input);
  }

  async closeExtensionView(connectionId: string): Promise<void> {
    await this.request("pi-gui:close-extension-view", { connectionId });
  }

  async runExtensionAction(request: ExtensionActionRequest): Promise<ExtensionActionEffect | null> {
    return (await this.request(
      "pi-gui:run-extension-action",
      request,
    )) as ExtensionActionEffect | null;
  }

  async getExtensionViewDocument(connectionId: string): Promise<ExtensionViewDocumentResult> {
    return (await this.request("pi-gui:get-extension-view-document", {
      connectionId,
    })) as ExtensionViewDocumentResult;
  }

  async getExtensionViewAsset(
    connectionId: string,
    assetPath: string,
  ): Promise<ExtensionViewAssetResult> {
    return (await this.request("pi-gui:get-extension-view-asset", {
      connectionId,
      path: assetPath,
    })) as ExtensionViewAssetResult;
  }

  async close(): Promise<void> {
    if (this.closed || this.socket.destroyed) return;
    this.closed = true;
    this.failPending(new Error("pi-core client closed"));
    await new Promise<void>((resolve) => {
      this.socket.once("close", () => resolve());
      this.socket.end();
    });
  }

  private flushWrites(): void {
    if (this.writing || this.closed || this.socket.destroyed) return;
    while (this.writeQueue.length > 0) {
      const frame = this.writeQueue.shift();
      if (frame === undefined) break;
      if (!this.socket.write(frame)) {
        this.writing = true;
        this.socket.once("drain", () => {
          this.writing = false;
          this.flushWrites();
        });
        return;
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    if (record.jsonrpc !== "2.0") return;
    const rawId = record.id;
    if (typeof rawId === "number" || typeof rawId === "string") {
      const pending = this.pending.get(Number(rawId));
      if (!pending) return;
      this.pending.delete(Number(rawId));
      const rawError = record.error;
      if (typeof rawError === "object" && rawError !== null && !Array.isArray(rawError)) {
        const errorRecord = rawError as Record<string, unknown>;
        const code = typeof errorRecord.code === "number" ? errorRecord.code : -32000;
        const message =
          typeof errorRecord.message === "string" ? errorRecord.message : "JSON-RPC error";
        pending.reject(new JsonRpcClientError(code, message, errorRecord.data));
        return;
      }
      pending.resolve(record.result);
      return;
    }
    if (rawId !== undefined) return;
    if (typeof record.method !== "string") return;
    const notification: JsonRpcNotification = {
      jsonrpc: "2.0",
      method: record.method,
      ...(record.params === undefined ? {} : { params: record.params }),
    };
    const method = canonicalNotificationMethod(record.method);
    for (const listener of [...this.notificationListeners]) {
      try {
        if (listener.length >= 2) {
          (listener as unknown as (method: string, params: unknown) => void)(
            record.method,
            record.params,
          );
        } else {
          listener(notification);
        }
      } catch {
        // A faulty listener must not break the client read loop.
      }
    }
    const listeners = this.methodListeners.get(method);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(record.params);
      } catch {
        // A faulty listener must not break the client read loop.
      }
    }
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

function canonicalNotificationMethod(method: string): string {
  switch (method) {
    case "stateChanged":
    case "state-changed":
    case "state_changed":
    case "pi-gui:state-changed":
    case "state-changed-notification":
      return "pi-gui:state-changed";
    case "selectedTranscriptChanged":
    case "selected-transcript-changed":
    case "selected_transcript_changed":
    case "pi-gui:selected-transcript-changed":
      return "pi-gui:selected-transcript-changed";
    case "terminalData":
    case "terminal-data":
    case "terminal_data":
    case "pi-gui:terminal-data":
      return "pi-gui:terminal-data";
    case "terminalExit":
    case "terminal-exit":
    case "terminal_exit":
    case "pi-gui:terminal-exit":
      return "pi-gui:terminal-exit";
    case "terminalError":
    case "terminal-error":
    case "terminal_error":
    case "pi-gui:terminal-error":
      return "pi-gui:terminal-error";
    case "extensionViewMessage":
    case "extension-view-message":
    case "pi-gui:extension-view-message":
      return "pi-gui:extension-view-message";
    case "extensionViewCatalogChanged":
    case "extension-view-catalog-changed":
    case "pi-gui:extension-view-catalog-changed":
      return "pi-gui:extension-view-catalog-changed";
    case "extensionUiChanged":
    case "extension-ui-changed":
    case "pi-gui:extension-ui-changed":
      return "pi-gui:extension-ui-changed";
    case "extensionViewOpenFile":
    case "extension-view-open-file":
    case "pi-gui:extension-view-open-file":
      return "pi-gui:extension-view-open-file";
    default:
      return method;
  }
}

export function connect(socketPath: string): Promise<PiCoreClient> {
  return PiCoreClient.connect(socketPath);
}
