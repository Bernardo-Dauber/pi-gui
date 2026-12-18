import type { BrowserWindow } from "electron";
import { PiCoreStore } from "@pi-gui/pi-core/domain/pi-core-store";
import type { GenerateThreadTitleOptions, PiSdkDriverConfig } from "@pi-gui/pi-sdk-driver";
import type { SessionRef, WorkspaceRef } from "@pi-gui/session-driver";
import { quarantinePersistedComposerAttachments } from "../ipc/composer-attachment-pixels";

export interface DesktopAppStoreOptions {
  readonly userDataDir: string;
  readonly initialWorkspacePaths: readonly string[];
  readonly getWindow?: () => BrowserWindow | null;
  readonly shouldKeepSessionDialogs?: (sessionRef: SessionRef) => boolean;
  readonly driverOptions?: Pick<
    PiSdkDriverConfig,
    | "builtinExtensions"
    | "desktopExtensions"
    | "onTurnCaptureBoundary"
    | "openUrl"
    | "turnCaptureTimeoutMs"
  >;
  readonly generateThreadTitleOverride?: (
    workspace: WorkspaceRef,
    options: GenerateThreadTitleOptions,
  ) => Promise<string | null | undefined>;
}

export class DesktopAppStore extends PiCoreStore {
  constructor(options: DesktopAppStoreOptions) {
    super({
      dataDir: options.userDataDir,
      initialWorkspacePaths: options.initialWorkspacePaths,
      env: process.env,
      quarantinePersistedComposerAttachments,
      ...(options.getWindow ? { getWindow: options.getWindow } : {}),
      ...(options.shouldKeepSessionDialogs
        ? { shouldKeepSessionDialogs: options.shouldKeepSessionDialogs }
        : {}),
      ...(options.driverOptions ? { driverOptions: options.driverOptions } : {}),
      ...(options.generateThreadTitleOverride
        ? { generateThreadTitleOverride: options.generateThreadTitleOverride }
        : {}),
    });
  }
}
