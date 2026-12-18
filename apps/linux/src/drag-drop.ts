/**
 * Linux drag-and-drop path resolution for `window.piApp.getPathForFile`.
 *
 * Tauri intercepts native drops and emits `tauri://drag-enter` / `tauri://drag-drop`
 * events carrying absolute paths; WebKit's `File` objects only keep the basename.
 * Matching dropped paths by basename gives the renderer a real filesystem path
 * without Electron's `webUtils.getPathForFile`.
 */

type Subscribe = <T>(channel: string, listener: (payload: T) => void) => () => void;

export interface DragDropPathResolver {
  getPathForFile(file: File): string;
  dispose(): void;
}

function extractPaths(payload: unknown): string[] {
  if (Array.isArray(payload)) {
    return payload.filter((value): value is string => typeof value === "string");
  }
  if (typeof payload === "object" && payload !== null) {
    const paths = (payload as { readonly paths?: unknown }).paths;
    if (Array.isArray(paths)) {
      return paths.filter((value): value is string => typeof value === "string");
    }
  }
  return [];
}

function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function fileSignature(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export function createDragDropPathResolver(subscribe: Subscribe): DragDropPathResolver {
  const byBasename = new Map<string, string[]>();
  const bySignature = new Map<string, string>();
  const assigned = new WeakMap<File, string>();
  let allPaths: string[] = [];

  const remember = (payload: unknown) => {
    const paths = extractPaths(payload);
    if (paths.length === 0) {
      return;
    }
    allPaths = paths;
    byBasename.clear();
    bySignature.clear();
    for (const filePath of paths) {
      const name = basename(filePath);
      if (!name) continue;
      const list = byBasename.get(name) ?? [];
      list.push(filePath);
      byBasename.set(name, list);
    }
  };

  const unlistenDrop = subscribe<unknown>("tauri://drag-drop", remember);
  const unlistenLegacyDrop = subscribe<unknown>("tauri://file-drop", remember);
  const unlistenEnter = subscribe<unknown>("tauri://drag-enter", remember);

  const getPathForFile = (file: File): string => {
    const assignedPath = assigned.get(file);
    if (assignedPath) {
      return assignedPath;
    }

    const direct = (file as File & { readonly path?: unknown }).path;
    if (typeof direct === "string" && direct.trim()) {
      assigned.set(file, direct.trim());
      return direct.trim();
    }

    const signature = fileSignature(file);
    const cached = bySignature.get(signature);
    if (cached) {
      assigned.set(file, cached);
      return cached;
    }

    const candidates = byBasename.get(file.name);
    if (candidates && candidates.length > 0) {
      const [matched, ...rest] = candidates;
      if (matched) {
        if (rest.length > 0) {
          byBasename.set(file.name, rest);
        } else {
          byBasename.delete(file.name);
        }
        bySignature.set(signature, matched);
        assigned.set(file, matched);
        return matched;
      }
    }

    const relative = (file as File & { readonly webkitRelativePath?: unknown }).webkitRelativePath;
    if (typeof relative === "string" && relative.trim()) {
      const suffix = `/${relative.trim().replace(/^\/+/, "")}`;
      const matched = allPaths.find((filePath) => filePath.endsWith(suffix));
      if (matched) {
        assigned.set(file, matched);
        return matched;
      }
    }

    // `webkitRelativePath` is relative to the chosen directory, not an absolute
    // path, so it cannot be used as an attachment fsPath by itself.
    return "";
  };

  return {
    getPathForFile,
    dispose: () => {
      unlistenDrop();
      unlistenLegacyDrop();
      unlistenEnter();
    },
  };
}
