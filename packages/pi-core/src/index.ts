export { PiCoreClient, JsonRpcClientError, connect } from "./client.js";
export type {
  HelloResult,
  PingResult,
  JsonRpcNotification,
  NotificationListener,
  MethodNotificationListener,
} from "./client.js";
export { startPiCoreServer, resolveSocketPath, resolveDataDir } from "./server.js";
export type { PiCoreServer, StartPiCoreServerOptions } from "./server.js";
export { PiCoreStore, resolvePiCoreDataDir } from "./domain/pi-core-store.js";
export type { PiCoreStoreOptions } from "./domain/pi-core-store.js";
export {
  STREAMING_UI_PUBLISH_INTERVAL_MS,
  StreamingUiPublisher,
} from "./domain/streaming-ui-publisher.js";
export { CORE_VERSION, MAX_MESSAGE_BYTES, PROTOCOL_VERSION, JSON_RPC_ERRORS } from "./protocol.js";
export {
  MAX_TERMINAL_SESSIONS_PER_ROOT,
  MAX_WRITE_LENGTH,
  TerminalService,
} from "./domain/terminal/terminal-service.js";
export type {
  TerminalClientHandle,
  TerminalEventSink,
  TerminalServiceOptions,
} from "./domain/terminal/terminal-service.js";
export { TERMINAL_EVENT_CHANNELS } from "./contracts/terminal.js";
export type {
  TerminalDataEvent,
  TerminalErrorEvent,
  TerminalEventChannel,
  TerminalEventPayload,
  TerminalExitEvent,
  TerminalPanelSnapshot,
  TerminalSessionSnapshot,
  TerminalSessionStatus,
  TerminalSize,
} from "./contracts/terminal.js";
export { TERMINAL_REPLAY_BUFFER_LENGTH, appendTerminalReplay } from "./contracts/terminal-model.js";
export type { TerminalReplayUpdate } from "./contracts/terminal-model.js";
