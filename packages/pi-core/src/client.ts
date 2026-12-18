import net from "node:net";
import { JSON_RPC_ERRORS, MAX_MESSAGE_BYTES, NdjsonDecoder, PROTOCOL_VERSION } from "./protocol.js";

export interface HelloResult {
  protocolVersion: number;
  coreVersion: string;
  maxMessageBytes: number;
  capabilities: string[];
}

export interface PingResult {
  pong: boolean;
}

export interface JsonRpcNotification<T = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: T;
}

export type NotificationListener = (notification: JsonRpcNotification) => void;
export type MethodNotificationListener<T = unknown> = (params: T) => void;

export class JsonRpcClientError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcClientError";
    this.code = code;
    this.data = data;
  }
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class PiCoreClient {
  private readonly socket: net.Socket;
  private readonly decoder: NdjsonDecoder;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly writeQueue: string[] = [];
  private writing = false;
  private closed = false;
  private readonly notificationListeners = new Set<NotificationListener>();
  private readonly methodListeners = new Map<string, Set<MethodNotificationListener>>();

  static connect(socketPath: string): Promise<PiCoreClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      const onError = (error: Error): void => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        resolve(new PiCoreClient(socket));
      });
    });
  }

  private constructor(socket: net.Socket) {
    this.socket = socket;
    this.decoder = new NdjsonDecoder(
      MAX_MESSAGE_BYTES,
      (line) => this.handleLine(line),
      () => {
        this.failPending(new Error("pi-core message exceeds maximum size"));
        socket.destroy();
      },
    );
    socket.on("data", (chunk: Buffer) => this.decoder.push(chunk));
    socket.on("error", (error: Error) => this.failPending(error));
    socket.on("close", () => {
      this.closed = true;
      this.writeQueue.length = 0;
      this.failPending(new Error("pi-core connection closed"));
    });
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new Error("pi-core connection closed"));
    }
    const id = this.nextId++;
    const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(message);
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error("Failed to encode request"));
    }
    if (encoded === undefined) return Promise.reject(new Error("Failed to encode request"));
    const frame = `${encoded}\n`;
    if (Buffer.byteLength(frame, "utf8") > MAX_MESSAGE_BYTES) {
      return Promise.reject(
        new JsonRpcClientError(JSON_RPC_ERRORS.messageTooLarge, "Message too large"),
      );
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writeQueue.push(frame);
      this.flushWrites();
    });
  }

  onNotification(listener: NotificationListener): () => void;
  onNotification<T = unknown>(method: string, listener: MethodNotificationListener<T>): () => void;
  onNotification<T = unknown>(
    methodOrListener: string | NotificationListener,
    listener?: MethodNotificationListener<T>,
  ): () => void {
    if (typeof methodOrListener === "function") {
      this.notificationListeners.add(methodOrListener);
      return () => {
        this.notificationListeners.delete(methodOrListener);
      };
    }
    if (!listener) throw new Error("Notification listener is required");
    const method = canonicalNotificationMethod(methodOrListener);
    let listeners = this.methodListeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.methodListeners.set(method, listeners);
    }
    const typed = listener as MethodNotificationListener;
    listeners.add(typed);
    return () => {
      listeners?.delete(typed);
      if (listeners?.size === 0) this.methodListeners.delete(method);
    };
  }

  on<T = unknown>(method: string, listener: MethodNotificationListener<T>): () => void {
    return this.onNotification(method, listener);
  }

  onStateChanged<T = unknown>(listener: MethodNotificationListener<T>): () => void {
    return this.onNotification("stateChanged", listener);
  }

  onSelectedTranscriptChanged<T = unknown>(listener: MethodNotificationListener<T>): () => void {
    return this.onNotification("selectedTranscriptChanged", listener);
  }

  async hello(protocolVersion = PROTOCOL_VERSION): Promise<HelloResult> {
    const result = await this.request("hello", { protocolVersion });
    return result as HelloResult;
  }

  async ping(): Promise<PingResult> {
    const result = await this.request("ping");
    return result as PingResult;
  }

  async close(): Promise<void> {
    if (this.closed || this.socket.destroyed) return;
    this.closed = true;
    this.failPending(new Error("pi-core client closed"));
    await new Promise<void>((resolve) => {
      this.socket.once("close", () => resolve());
      this.socket.end();
    });
  }

  private flushWrites(): void {
    if (this.writing || this.closed || this.socket.destroyed) return;
    while (this.writeQueue.length > 0) {
      const frame = this.writeQueue.shift();
      if (frame === undefined) break;
      if (!this.socket.write(frame)) {
        this.writing = true;
        this.socket.once("drain", () => {
          this.writing = false;
          this.flushWrites();
        });
        return;
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    if (record.jsonrpc !== "2.0") return;
    const rawId = record.id;
    if (typeof rawId === "number" || typeof rawId === "string") {
      const pending = this.pending.get(Number(rawId));
      if (!pending) return;
      this.pending.delete(Number(rawId));
      const rawError = record.error;
      if (typeof rawError === "object" && rawError !== null && !Array.isArray(rawError)) {
        const errorRecord = rawError as Record<string, unknown>;
        const code = typeof errorRecord.code === "number" ? errorRecord.code : -32000;
        const message =
          typeof errorRecord.message === "string" ? errorRecord.message : "JSON-RPC error";
        pending.reject(new JsonRpcClientError(code, message, errorRecord.data));
        return;
      }
      pending.resolve(record.result);
      return;
    }
    if (rawId !== undefined) return;
    if (typeof record.method !== "string") return;
    const notification: JsonRpcNotification = {
      jsonrpc: "2.0",
      method: record.method,
      ...(record.params === undefined ? {} : { params: record.params }),
    };
    const method = canonicalNotificationMethod(record.method);
    for (const listener of [...this.notificationListeners]) {
      try {
        if (listener.length >= 2) {
          (listener as unknown as (method: string, params: unknown) => void)(
            record.method,
            record.params,
          );
        } else {
          listener(notification);
        }
      } catch {
        // A faulty listener must not break the client read loop.
      }
    }
    const listeners = this.methodListeners.get(method);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(record.params);
      } catch {
        // A faulty listener must not break the client read loop.
      }
    }
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

function canonicalNotificationMethod(method: string): string {
  switch (method) {
    case "stateChanged":
    case "state-changed":
    case "state_changed":
    case "pi-gui:state-changed":
    case "state-changed-notification":
      return "pi-gui:state-changed";
    case "selectedTranscriptChanged":
    case "selected-transcript-changed":
    case "selected_transcript_changed":
    case "pi-gui:selected-transcript-changed":
      return "pi-gui:selected-transcript-changed";
    default:
      return method;
  }
}

export function connect(socketPath: string): Promise<PiCoreClient> {
  return PiCoreClient.connect(socketPath);
}
