import type { DesktopEditorList } from "../../desktop/contracts/editors";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface EditorsBridge {
  listEditors(): Promise<DesktopEditorList>;
  setPreferredEditor(editorId: string): Promise<DesktopEditorList>;
  openWorkspaceInEditor(workspaceId: string, editorId: string): Promise<DesktopEditorList>;
  openInEditor(workspaceId: string, editorId: string): Promise<DesktopEditorList>;
  openFileInEditor(
    workspaceId: string,
    filePath: string,
    editorId: string,
  ): Promise<DesktopEditorList>;
}

export function createEditorsBridge(invoke: Invoke): EditorsBridge {
  return {
    listEditors: () => invoke<DesktopEditorList>("list_editors"),
    setPreferredEditor: (editorId: string) =>
      invoke<DesktopEditorList>("set_preferred_editor", { editorId }),
    openWorkspaceInEditor: (workspaceId: string, editorId: string) =>
      invoke<DesktopEditorList>("open_workspace_in_editor", { workspaceId, editorId }),
    openInEditor: (workspaceId: string, editorId: string) =>
      invoke<DesktopEditorList>("open_in_editor", { workspaceId, editorId }),
    openFileInEditor: (workspaceId: string, filePath: string, editorId: string) =>
      invoke<DesktopEditorList>("open_file_in_editor", { workspaceId, filePath, editorId }),
  };
}
