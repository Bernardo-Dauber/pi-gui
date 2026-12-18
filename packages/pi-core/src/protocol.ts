export const PROTOCOL_VERSION = 1;
export const CORE_VERSION = "0.0.0";
export const MAX_MESSAGE_BYTES = 8_388_608;

export const JSON_RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  versionNotSupported: -32001,
  messageTooLarge: -32002,
} as const;

// Accumulates UTF-8 bytes per line without letting an unterminated frame grow
// past the limit. Once a frame overflows, the decoder stops retaining data.
export class NdjsonDecoder {
  private parts: Buffer[] = [];
  private bytes = 0;
  private poisoned = false;

  constructor(
    private readonly maxBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onOverflow: () => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.poisoned) return;
    let start = 0;
    while (true) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      const length = end - start;
      if (this.bytes + length > this.maxBytes) {
        this.poisoned = true;
        this.parts = [];
        this.bytes = 0;
        this.onOverflow();
        return;
      }
      if (length > 0) {
        this.parts.push(chunk.subarray(start, end));
        this.bytes += length;
      }
      if (newline === -1) return;
      const line = this.takeLine();
      if (line.trim().length > 0) this.onLine(line);
      start = newline + 1;
      if (start === chunk.length) return;
    }
  }

  private takeLine(): string {
    const single = this.parts[0];
    const line =
      this.parts.length === 1 && single !== undefined
        ? single.toString("utf8")
        : Buffer.concat(this.parts, this.bytes).toString("utf8");
    this.parts = [];
    this.bytes = 0;
    return line;
  }
}
