import type { ClipboardImageRead } from "../../desktop/contracts/composer-attachments";

/**
 * The renderer's `readClipboardImage` API is synchronous (Ctrl+V handler), while
 * Tauri IPC is asynchronous. Keep a latest-read cache refreshed on focus and
 * modifier key presses so paste has an image ready without blocking the UI.
 */

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface ClipboardImageController {
  read(): ClipboardImageRead;
  refresh(): Promise<ClipboardImageRead>;
  dispose(): void;
}

function isClipboardImageRead(value: unknown): value is ClipboardImageRead {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as { readonly ok?: unknown };
  return typeof record.ok === "boolean";
}

const EMPTY_RESULT: ClipboardImageRead = { ok: false };

export function createClipboardImageController(invoke: Invoke): ClipboardImageController {
  let latest: ClipboardImageRead = EMPTY_RESULT;
  let pending: Promise<ClipboardImageRead> | undefined;

  const refresh = (): Promise<ClipboardImageRead> => {
    if (pending) {
      return pending;
    }
    pending = invoke<ClipboardImageRead>("read_clipboard_image")
      .then((result) => {
        if (isClipboardImageRead(result)) {
          latest = result;
        }
        return latest;
      })
      .catch((error: unknown) => {
        console.error("[piApp] read_clipboard_image failed", error);
        return latest;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };

  const triggerRefresh = () => {
    refresh().catch((error: unknown) => {
      console.error("[piApp] clipboard refresh failed", error);
    });
  };
  const onVisibilityChange = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      triggerRefresh();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "Control" ||
      event.key === "Meta" ||
      ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v")
    ) {
      triggerRefresh();
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("focus", triggerRefresh);
    window.addEventListener("keydown", onKeyDown, true);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  triggerRefresh();

  return {
    read: () => latest,
    refresh,
    dispose: () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", triggerRefresh);
        window.removeEventListener("keydown", onKeyDown, true);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    },
  };
}
