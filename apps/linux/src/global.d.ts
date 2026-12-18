import type { PiDesktopApi } from "../../desktop/contracts/ipc";

export {};

declare global {
  interface Window {
    piApp?: PiDesktopApi;
  }
}
