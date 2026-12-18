export {};

export interface TauriWindowHandle {
  minimize(): Promise<void>;
  maximize(): Promise<void>;
  unmaximize(): Promise<void>;
  isMaximized(): Promise<boolean>;
  close(): Promise<void>;
}

export interface TauriGlobal {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  };
  event: {
    listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>;
  };
  window: {
    getCurrentWindow(): TauriWindowHandle;
  };
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}
