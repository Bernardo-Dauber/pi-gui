import { createRequire } from "node:module";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  TERMINAL_EVENT_CHANNELS,
  type TerminalDataEvent,
  type TerminalErrorEvent,
  type TerminalEventChannel,
  type TerminalEventPayload,
  type TerminalExitEvent,
  type TerminalPanelSnapshot,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalSize,
} from "../../contracts/terminal.js";
import { appendTerminalReplay } from "../../contracts/terminal-model.js";

type NodePty = typeof import("node-pty");
type IPty = import("node-pty").IPty;
type IDisposable = import("node-pty").IDisposable;

const require = createRequire(import.meta.url);
let nodePty: NodePty | undefined;

const DEFAULT_TERMINAL_SIZE: TerminalSize = { cols: 80, rows: 24 };
export const MAX_WRITE_LENGTH = 128 * 1024;
export const MAX_TERMINAL_SESSIONS_PER_ROOT = 8;

export interface TerminalClientHandle {
  readonly clientId: string | number;
  isOpen(): boolean;
  /**
   * Delivers a terminal event to the owning client. Return `false` for
   * terminal data when the transport needs the PTY paused until it catches up.
   */
  sendEvent(channel: TerminalEventChannel, payload: TerminalEventPayload): boolean;
}

export type TerminalEventSink = TerminalClientHandle;

interface TerminalRoot {
  readonly rootKey: string;
  readonly workspaceRootKey: string;
  readonly workspaceId: string;
  readonly terminalScopeId: string;
  readonly cwd: string;
  activeSessionId: string | undefined;
  readonly sessionIds: string[];
}

interface TerminalSession {
  readonly id: string;
  readonly workspaceId: string;
  readonly terminalScopeId: string;
  readonly rootKey: string;
  readonly cwd: string;
  readonly ownerClientId: string | number;
  readonly owner: TerminalClientHandle;
  shell: string;
  title: string;
  status: TerminalSessionStatus;
  replay: string;
  truncated: boolean;
  exitCode: number | undefined;
  signal: number | undefined;
  size: TerminalSize;
  outputPaused: boolean;
  pty: IPty | undefined;
  dataSubscription: IDisposable | undefined;
  exitSubscription: IDisposable | undefined;
}

export interface TerminalServiceOptions {
  readonly getWorkspacePath: (workspaceId: string) => string | undefined;
  readonly getIntegratedTerminalShell: () => string | undefined;
  readonly isPackaged: boolean;
}

export class TerminalService {
  private readonly rootsByKey = new Map<string, TerminalRoot>();
  private readonly sessionsById = new Map<string, TerminalSession>();
  private nextSessionNumber = 1;

  constructor(private readonly options: TerminalServiceOptions) {}

  ensurePanel(
    client: TerminalClientHandle,
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): TerminalPanelSnapshot {
    const root = this.ensureRoot(client, workspaceId, terminalScopeId);
    if (!root.activeSessionId || root.sessionIds.length === 0) {
      const session = this.createSessionForRoot(client, root, size);
      root.sessionIds.push(session.id);
      root.activeSessionId = session.id;
    }
    return this.snapshotRoot(root);
  }

  createSession(
    client: TerminalClientHandle,
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): TerminalPanelSnapshot {
    const root = this.ensureRoot(client, workspaceId, terminalScopeId);
    if (root.sessionIds.length >= MAX_TERMINAL_SESSIONS_PER_ROOT) {
      throw new Error(
        `A workspace can have up to ${MAX_TERMINAL_SESSIONS_PER_ROOT} terminal tabs.`,
      );
    }
    const session = this.createSessionForRoot(client, root, size);
    root.sessionIds.push(session.id);
    root.activeSessionId = session.id;
    return this.snapshotRoot(root);
  }

  setActiveSession(
    client: TerminalClientHandle,
    workspaceId: string,
    terminalScopeId: string,
    terminalId: string,
  ): TerminalPanelSnapshot {
    const session = this.requireOwnedSession(client, terminalId);
    if (session.workspaceId !== workspaceId || session.terminalScopeId !== terminalScopeId) {
      throw new Error(`Terminal session ${terminalId} does not belong to this thread`);
    }
    const root = this.requireRoot(session.rootKey);
    if (!root.sessionIds.includes(terminalId)) {
      throw new Error(`Unknown terminal session: ${terminalId}`);
    }
    root.activeSessionId = terminalId;
    return this.snapshotRoot(root);
  }

  write(client: TerminalClientHandle, terminalId: string, data: string): void {
    const session = this.requireOwnedSession(client, terminalId);
    if (typeof data !== "string" || data.length === 0) {
      return;
    }
    const pty = session.pty;
    if (!pty) {
      return;
    }
    // Chunk large input (e.g. a big paste) instead of dropping it, so no data is
    // silently lost. Split on code-unit boundaries but never inside a UTF-16
    // surrogate pair.
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + MAX_WRITE_LENGTH, data.length);
      if (end < data.length) {
        const code = data.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          end -= 1;
        }
      }
      pty.write(data.slice(offset, end));
      offset = end;
    }
  }

  resize(client: TerminalClientHandle, terminalId: string, size: TerminalSize): void {
    const session = this.requireOwnedSession(client, terminalId);
    const normalizedSize = normalizeSize(size);
    session.size = normalizedSize;
    session.pty?.resize(normalizedSize.cols, normalizedSize.rows);
  }

  restart(
    client: TerminalClientHandle,
    terminalId: string,
    size?: Partial<TerminalSize>,
  ): TerminalPanelSnapshot {
    const session = this.requireOwnedSession(client, terminalId);
    this.disposePty(session);
    session.shell = this.resolveShell();
    session.title = this.defaultTitle(session);
    session.status = "running";
    session.replay = "";
    session.truncated = false;
    session.exitCode = undefined;
    session.signal = undefined;
    session.size = normalizeSize(size ?? session.size);
    this.spawnPty(session);
    return this.snapshotRoot(this.requireRoot(session.rootKey));
  }

  close(client: TerminalClientHandle, terminalId: string): TerminalPanelSnapshot | null {
    const session = this.requireOwnedSession(client, terminalId);
    const root = this.requireRoot(session.rootKey);
    this.disposeSession(session);
    this.sessionsById.delete(session.id);

    const index = root.sessionIds.indexOf(session.id);
    if (index >= 0) {
      root.sessionIds.splice(index, 1);
    }

    if (root.sessionIds.length === 0) {
      this.rootsByKey.delete(root.rootKey);
      return null;
    }

    if (root.activeSessionId === session.id) {
      const nextIndex = Math.min(index, root.sessionIds.length - 1);
      root.activeSessionId = root.sessionIds[nextIndex];
    }
    return this.snapshotRoot(root);
  }

  setTitle(client: TerminalClientHandle, terminalId: string, title: string): void {
    const session = this.requireOwnedSession(client, terminalId);
    const normalizedTitle = title.trim();
    session.title =
      normalizedTitle.length > 0 ? normalizedTitle.slice(0, 80) : this.defaultTitle(session);
  }

  resumeOutput(terminalId: string): void {
    const session = this.sessionsById.get(terminalId);
    if (!session || !session.outputPaused) {
      return;
    }
    session.outputPaused = false;
    try {
      session.pty?.resume();
    } catch {
      // The PTY may have exited while its output was paused.
    }
  }

  retainWorkspacePaths(workspacePaths: readonly string[]): void {
    const retained = new Set(
      workspacePaths.map((workspacePath) => normalizeRootKey(workspacePath)),
    );
    for (const [rootKey, root] of this.rootsByKey) {
      if (!retained.has(root.workspaceRootKey)) {
        for (const sessionId of root.sessionIds) {
          const session = this.sessionsById.get(sessionId);
          if (session) {
            this.disposeSession(session);
            this.sessionsById.delete(session.id);
          }
        }
        this.rootsByKey.delete(rootKey);
      }
    }
  }

  disposeClient(clientId: string | number): void {
    const rootKeysToDelete = new Set<string>();
    for (const [sessionId, session] of this.sessionsById) {
      if (session.ownerClientId !== clientId) {
        continue;
      }
      this.disposeSession(session);
      this.sessionsById.delete(sessionId);
      rootKeysToDelete.add(session.rootKey);
    }
    for (const rootKey of rootKeysToDelete) {
      this.rootsByKey.delete(rootKey);
    }
  }

  dispose(): void {
    for (const session of this.sessionsById.values()) {
      this.disposeSession(session);
    }
    this.sessionsById.clear();
    this.rootsByKey.clear();
  }

  private ensureRoot(
    client: TerminalClientHandle,
    workspaceId: string,
    terminalScopeId: string,
  ): TerminalRoot {
    const normalizedScopeId = terminalScopeId.trim();
    if (!normalizedScopeId) {
      throw new Error("Terminal scope is required");
    }
    const workspacePath = this.options.getWorkspacePath(workspaceId);
    if (!workspacePath) {
      throw new Error(`Unknown workspace: ${workspaceId}`);
    }
    ensureDirectory(workspacePath);
    const workspaceRootKey = normalizeRootKey(workspacePath);
    const rootKey = `${String(client.clientId)}\0${workspaceRootKey}\0${normalizedScopeId}`;
    const existingRoot = this.rootsByKey.get(rootKey);
    if (existingRoot) {
      return existingRoot;
    }
    const root: TerminalRoot = {
      rootKey,
      workspaceRootKey,
      workspaceId,
      terminalScopeId: normalizedScopeId,
      cwd: workspaceRootKey,
      activeSessionId: undefined,
      sessionIds: [],
    };
    this.rootsByKey.set(rootKey, root);
    return root;
  }

  private createSessionForRoot(
    client: TerminalClientHandle,
    root: TerminalRoot,
    size?: Partial<TerminalSize>,
  ): TerminalSession {
    const session: TerminalSession = {
      id: `terminal-${Date.now().toString(36)}-${this.nextSessionNumber++}`,
      workspaceId: root.workspaceId,
      terminalScopeId: root.terminalScopeId,
      rootKey: root.rootKey,
      cwd: root.cwd,
      ownerClientId: client.clientId,
      owner: client,
      shell: this.resolveShell(),
      title: "",
      status: "running",
      replay: "",
      truncated: false,
      exitCode: undefined,
      signal: undefined,
      size: normalizeSize(size),
      outputPaused: false,
      pty: undefined,
      dataSubscription: undefined,
      exitSubscription: undefined,
    };
    session.title = this.defaultTitle(session);
    this.sessionsById.set(session.id, session);
    this.spawnPty(session);
    return session;
  }

  private spawnPty(session: TerminalSession): void {
    try {
      ensureNodePtySpawnHelperExecutable(this.options.isPackaged);
      session.pty = loadNodePty().spawn(session.shell, [], {
        name: "xterm-256color",
        cols: session.size.cols,
        rows: session.size.rows,
        cwd: session.cwd,
        env: buildTerminalEnv(),
      });
    } catch (error) {
      session.status = "error";
      const message = error instanceof Error ? error.message : String(error);
      this.appendReplay(session, `${message}\r\n`);
      const payload: TerminalErrorEvent = { terminalId: session.id, message };
      this.sendToOwner(session, TERMINAL_EVENT_CHANNELS.error, payload);
      return;
    }

    const pty = session.pty;
    session.dataSubscription = pty.onData((data) => {
      this.appendReplay(session, data);
      const payload: TerminalDataEvent = { terminalId: session.id, data };
      const accepted = this.sendToOwner(session, TERMINAL_EVENT_CHANNELS.data, payload);
      if (!accepted) {
        this.pauseOutput(session);
      }
    });
    session.exitSubscription = pty.onExit(({ exitCode, signal }) => {
      session.status = "exited";
      session.exitCode = exitCode;
      session.signal = signal;
      if (process.platform !== "win32") {
        killUnixProcessGroup(pty.pid);
      }
      // The PTY has exited on its own; drop the handle and listeners so a later
      // Restart can't signal a recycled PID's process group and stale onData
      // callbacks can't fire.
      session.dataSubscription?.dispose();
      session.exitSubscription?.dispose();
      session.dataSubscription = undefined;
      session.exitSubscription = undefined;
      session.pty = undefined;
      session.outputPaused = false;
      const payload: TerminalExitEvent = { terminalId: session.id, exitCode, signal };
      this.sendToOwner(session, TERMINAL_EVENT_CHANNELS.exit, payload);
    });
  }

  private appendReplay(session: TerminalSession, data: string): void {
    const nextReplay = appendTerminalReplay(session.replay, data, session.truncated);
    session.replay = nextReplay.replay;
    session.truncated = nextReplay.truncated;
  }

  private sendToOwner(
    session: TerminalSession,
    channel: TerminalEventChannel,
    payload: TerminalEventPayload,
  ): boolean {
    const owner = session.owner;
    if (owner.clientId !== session.ownerClientId || !owner.isOpen()) {
      return true;
    }
    try {
      return owner.sendEvent(channel, payload);
    } catch {
      return false;
    }
  }

  private pauseOutput(session: TerminalSession): void {
    if (session.outputPaused) {
      return;
    }
    session.outputPaused = true;
    try {
      session.pty?.pause();
    } catch {
      // The PTY may have exited before the pause reached it.
    }
  }

  private requireOwnedSession(client: TerminalClientHandle, terminalId: string): TerminalSession {
    const session = this.sessionsById.get(terminalId);
    if (!session || session.ownerClientId !== client.clientId) {
      throw new Error(`Unknown terminal session: ${terminalId}`);
    }
    return session;
  }

  private requireRoot(rootKey: string): TerminalRoot {
    const root = this.rootsByKey.get(rootKey);
    if (!root) {
      throw new Error(`Unknown terminal root: ${rootKey}`);
    }
    return root;
  }

  private snapshotRoot(root: TerminalRoot): TerminalPanelSnapshot {
    const sessions = root.sessionIds
      .map((sessionId) => this.sessionsById.get(sessionId))
      .filter((session): session is TerminalSession => Boolean(session));
    const activeSessionId =
      root.activeSessionId && sessions.some((session) => session.id === root.activeSessionId)
        ? root.activeSessionId
        : (sessions[0]?.id ?? "");
    return {
      workspaceId: root.workspaceId,
      rootKey: root.rootKey,
      activeSessionId,
      sessions: sessions.map((session) => this.snapshotSession(session)),
    };
  }

  private snapshotSession(session: TerminalSession): TerminalSessionSnapshot {
    return {
      id: session.id,
      workspaceId: session.workspaceId,
      cwd: session.cwd,
      shell: session.shell,
      title: session.title,
      status: session.status,
      replay: session.replay,
      truncated: session.truncated,
      exitCode: session.exitCode,
      signal: session.signal,
    };
  }

  private disposeSession(session: TerminalSession): void {
    this.disposePty(session);
  }

  private disposePty(session: TerminalSession): void {
    const pty = session.pty;
    session.dataSubscription?.dispose();
    session.exitSubscription?.dispose();
    session.dataSubscription = undefined;
    session.exitSubscription = undefined;
    if (pty && process.platform !== "win32") {
      killUnixProcessGroup(pty.pid);
    }
    try {
      pty?.kill();
    } catch {
      // Best-effort cleanup when the child process has already exited.
    }
    session.pty = undefined;
    session.outputPaused = false;
  }

  private defaultTitle(session: TerminalSession): string {
    return `Terminal ${session.id.split("-").at(-1) ?? ""}`.trim();
  }

  private resolveShell(): string {
    const configuredShell = this.options.getIntegratedTerminalShell()?.trim();
    const shellPath = configuredShell || process.env.SHELL || defaultShellForPlatform();
    if (process.platform !== "win32" && !path.isAbsolute(shellPath)) {
      throw new Error(`Integrated terminal shell must be an absolute path: ${shellPath}`);
    }
    ensureExecutable(shellPath);
    return shellPath;
  }
}

function normalizeSize(size?: Partial<TerminalSize>): TerminalSize {
  return {
    cols: clampInteger(size?.cols, DEFAULT_TERMINAL_SIZE.cols, 10, 500),
    rows: clampInteger(size?.rows, DEFAULT_TERMINAL_SIZE.rows, 4, 200),
  };
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value as number)));
}

function normalizeRootKey(workspacePath: string): string {
  try {
    return realpathSync.native(workspacePath);
  } catch {
    return path.resolve(workspacePath);
  }
}

function ensureDirectory(directoryPath: string): void {
  const stats = statSync(directoryPath);
  if (!stats.isDirectory()) {
    throw new Error(`Workspace is not a directory: ${directoryPath}`);
  }
}

function ensureExecutable(shellPath: string): void {
  if (process.platform === "win32") {
    return;
  }
  accessSync(shellPath, constants.X_OK);
}

function defaultShellForPlatform(): string {
  if (process.platform === "win32") {
    return process.env.ComSpec || "cmd.exe";
  }
  if (process.platform === "darwin") {
    return "/bin/zsh";
  }
  return "/bin/bash";
}

function buildTerminalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  env.TERM = "xterm-256color";
  delete env.TERMINFO;
  delete env.TERMINFO_DIRS;
  return env;
}

function ensureNodePtySpawnHelperExecutable(isPackaged: boolean): void {
  if (process.platform === "win32") {
    return;
  }
  const packageDir = path.dirname(require.resolve("node-pty/package.json"));
  const helperPath = resolveNodePtySpawnHelperPath(packageDir);
  if (!helperPath) {
    return;
  }
  try {
    accessSync(helperPath, constants.X_OK);
  } catch (error) {
    if (isPackaged) {
      throw error;
    }
    chmodSync(helperPath, 0o755);
  }
}

function loadNodePty(): NodePty {
  nodePty ??= require("node-pty") as NodePty;
  return nodePty;
}

function killUnixProcessGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  killUnixSessionMembers(pid);
  try {
    process.kill(-pid, "SIGHUP");
    return;
  } catch {
    // Fall back to the direct child when the process is not a group leader.
  }
  try {
    process.kill(pid, "SIGHUP");
  } catch {
    // Best-effort cleanup; the process may already be gone.
  }
}

// Interactive shells put background jobs in their own process groups, but the
// whole PTY tree shares the shell's session id. Signal those members too so a
// natural shell exit or restart does not leave background children behind.
function killUnixSessionMembers(sessionId: number): void {
  if (process.platform !== "linux") {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const memberPid = Number(entry);
    if (memberPid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const closeIndex = stat.lastIndexOf(")");
      if (closeIndex < 0) continue;
      const fields = stat.slice(closeIndex + 2).split(" ");
      if (Number(fields[3]) !== sessionId) continue;
      process.kill(memberPid, "SIGHUP");
    } catch {
      // The process vanished or belongs to another user; best-effort cleanup.
    }
  }
}

function resolveNodePtySpawnHelperPath(packageDir: string): string | undefined {
  const candidateDirs = [
    path.join(packageDir, "build", "Release"),
    path.join(packageDir, "prebuilds", `${process.platform}-${process.arch}`),
  ];
  for (const candidateDir of candidateDirs) {
    const ptyNodePath = path.join(candidateDir, "pty.node");
    const helperPath = path.join(candidateDir, "spawn-helper");
    if (existsSync(ptyNodePath) && existsSync(helperPath)) {
      return helperPath;
    }
  }
  return undefined;
}
