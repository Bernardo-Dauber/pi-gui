import type { DesktopNotificationPermissionStatus } from "../../desktop/contracts/ipc";
import { desktopIpc } from "../../desktop/contracts/ipc";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Subscribe = <T>(channel: string, listener: (payload: T) => void) => () => void;

export interface NotificationsBridge {
  getPermissionStatus(): Promise<DesktopNotificationPermissionStatus>;
  requestPermission(): Promise<DesktopNotificationPermissionStatus>;
  openSystemSettings(): Promise<void>;
  onPermissionStatusChanged(
    callback: (status: DesktopNotificationPermissionStatus) => void,
  ): () => void;
}

function normalizeStatus(value: unknown): DesktopNotificationPermissionStatus {
  switch (value) {
    case "granted":
    case "denied":
    case "default":
    case "unsupported":
    case "unknown":
      return value;
    default:
      return "unknown";
  }
}

export function createNotificationsBridge(options: {
  readonly invoke: Invoke;
  readonly subscribe: Subscribe;
}): NotificationsBridge {
  return {
    getPermissionStatus: async () =>
      normalizeStatus(await options.invoke<string>("get_notification_permission_status")),
    requestPermission: async () =>
      normalizeStatus(await options.invoke<string>("request_notification_permission")),
    openSystemSettings: async () => {
      await options.invoke<void>("open_system_notification_settings");
    },
    onPermissionStatusChanged: (callback) =>
      options.subscribe<DesktopNotificationPermissionStatus>(
        desktopIpc.notificationPermissionStatusChanged,
        (status) => {
          callback(normalizeStatus(status));
        },
      ),
  };
}
