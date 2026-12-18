import { desktopIpc } from "../../desktop/contracts/ipc";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Subscribe = <T>(channel: string, listener: (payload: T) => void) => () => void;

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export interface ThemeController {
  getMode(): Promise<ThemeMode>;
  getResolvedTheme(): Promise<ResolvedTheme>;
  setMode(mode: ThemeMode): Promise<void>;
  onChanged(callback: (theme: ResolvedTheme) => void): () => void;
  dispose(): void;
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "light" || value === "dark";
}

function isResolvedTheme(value: unknown): value is ResolvedTheme {
  return value === "light" || value === "dark";
}

export function createThemeController(options: {
  readonly invoke: Invoke;
  readonly subscribe: Subscribe;
}): ThemeController {
  let mode: ThemeMode = "system";
  let resolved: ResolvedTheme = "light";
  let backendAvailable = false;
  const listeners = new Set<(theme: ResolvedTheme) => void>();
  const mediaQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : undefined;

  const notify = () => {
    const theme = resolved;
    for (const listener of [...listeners]) {
      try {
        listener(theme);
      } catch (error: unknown) {
        console.error("[piApp] theme listener failed", error);
      }
    }
  };

  const updateResolved = (next: unknown): boolean => {
    if (!isResolvedTheme(next)) {
      return false;
    }
    const changed = resolved !== next;
    resolved = next;
    if (changed) {
      notify();
    }
    return true;
  };

  const unsubscribeTheme = options.subscribe<ResolvedTheme>(desktopIpc.themeChanged, (payload) => {
    backendAvailable = true;
    updateResolved(payload);
  });

  const onMediaChange = () => {
    if (backendAvailable || mode !== "system") {
      return;
    }
    updateResolved(mediaQuery?.matches ? "dark" : "light");
  };
  mediaQuery?.addEventListener("change", onMediaChange);

  const ready = (async () => {
    try {
      const [backendMode, backendResolved] = await Promise.all([
        options.invoke<ThemeMode>("get_theme_mode"),
        options.invoke<ResolvedTheme>("get_resolved_theme"),
      ]);
      if (isThemeMode(backendMode)) {
        mode = backendMode;
      }
      if (isResolvedTheme(backendResolved)) {
        resolved = backendResolved;
        backendAvailable = true;
      }
    } catch (error: unknown) {
      console.error("[piApp] theme backend unavailable", error);
      resolved = mediaQuery?.matches ? "dark" : "light";
    }
  })();
  // Avoid an unhandled rejection warning if a caller never awaits a getter.
  ready.catch((error: unknown) => {
    console.error("[piApp] theme initialization failed", error);
  });

  return {
    getMode: async () => {
      await ready;
      return mode;
    },
    getResolvedTheme: async () => {
      await ready;
      return resolved;
    },
    setMode: async (next: ThemeMode) => {
      await ready;
      mode = next;
      try {
        const backendResolved = await options.invoke<ResolvedTheme>("set_theme_mode", {
          mode: next,
        });
        backendAvailable = true;
        if (!updateResolved(backendResolved)) {
          notify();
        }
      } catch (error: unknown) {
        console.error("[piApp] set_theme_mode failed", error);
        if (next === "system") {
          updateResolved(mediaQuery?.matches ? "dark" : "light");
        } else {
          updateResolved(next);
        }
        notify();
      }
    },
    onChanged: (callback) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    dispose: () => {
      listeners.clear();
      unsubscribeTheme();
      mediaQuery?.removeEventListener("change", onMediaChange);
    },
  };
}
