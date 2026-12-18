import type { WebContents } from "electron";
import type { TerminalPanelSnapshot, TerminalSize } from "@pi-gui/pi-core/contracts/terminal";
import {
  TerminalService as CoreTerminalService,
  type TerminalClientHandle,
} from "@pi-gui/pi-core/domain/terminal/terminal-service";

export interface TerminalServiceOptions {
  readonly getWorkspacePath: (workspaceId: string) => string | undefined;
  readonly getIntegratedTerminalShell: () => string | undefined;
  readonly isPackaged: boolean;
}

function clientFor(webContents: WebContents): TerminalClientHandle {
  return {
    clientId: webContents.id,
    isOpen: () => !webContents.isDestroyed(),
    sendEvent: (channel, payload) => {
      if (!webContents.isDestroyed()) {
        webContents.send(channel, payload);
      }
      return true;
    },
  };
}

/** Thin Electron adapter over the shared pi-core terminal service. */
export class TerminalService {
  private readonly service: CoreTerminalService;

  constructor(options: TerminalServiceOptions) {
    this.service = new CoreTerminalService(options);
  }

  ensurePanel(
    webContents: WebContents,
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): TerminalPanelSnapshot {
    return this.service.ensurePanel(clientFor(webContents), workspaceId, terminalScopeId, size);
  }

  createSession(
    webContents: WebContents,
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ): TerminalPanelSnapshot {
    return this.service.createSession(clientFor(webContents), workspaceId, terminalScopeId, size);
  }

  setActiveSession(
    webContents: WebContents,
    workspaceId: string,
    terminalScopeId: string,
    terminalId: string,
  ): TerminalPanelSnapshot {
    return this.service.setActiveSession(
      clientFor(webContents),
      workspaceId,
      terminalScopeId,
      terminalId,
    );
  }

  write(webContents: WebContents, terminalId: string, data: string): void {
    this.service.write(clientFor(webContents), terminalId, data);
  }

  resize(webContents: WebContents, terminalId: string, size: TerminalSize): void {
    this.service.resize(clientFor(webContents), terminalId, size);
  }

  restart(
    webContents: WebContents,
    terminalId: string,
    size?: Partial<TerminalSize>,
  ): TerminalPanelSnapshot {
    return this.service.restart(clientFor(webContents), terminalId, size);
  }

  close(webContents: WebContents, terminalId: string): TerminalPanelSnapshot | null {
    return this.service.close(clientFor(webContents), terminalId);
  }

  setTitle(webContents: WebContents, terminalId: string, title: string): void {
    this.service.setTitle(clientFor(webContents), terminalId, title);
  }

  retainWorkspacePaths(workspacePaths: readonly string[]): void {
    this.service.retainWorkspacePaths(workspacePaths);
  }

  disposeWebContents(webContentsId: number): void {
    this.service.disposeClient(webContentsId);
  }

  dispose(): void {
    this.service.dispose();
  }
}
