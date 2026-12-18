type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface FilesBridge {
  openExternalUrl(url: string): Promise<void>;
  revealPath(path: string): Promise<void>;
  openWorkspaceInFinder(workspaceId: string): Promise<void>;
  revealWorkspaceFile(workspaceId: string, filePath: string): Promise<void>;
}

export function createFilesBridge(invoke: Invoke): FilesBridge {
  return {
    openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),
    revealPath: (path: string) => invoke<void>("reveal_path", { path }),
    openWorkspaceInFinder: (workspaceId: string) =>
      invoke<void>("open_workspace_in_finder", { workspaceId }),
    revealWorkspaceFile: (workspaceId: string, filePath: string) =>
      invoke<void>("reveal_workspace_file", { workspaceId, filePath }),
  };
}
