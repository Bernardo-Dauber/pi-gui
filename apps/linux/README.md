# Pi Linux shell (minimal Tauri v2)

This workspace is the Task 08 proof for the Linux port: a small Tauri v2 shell that starts
`pi-core`, supervises it, and renders a minimal ping page. It is deliberately not the full
desktop UI yet; `apps/desktop` (Electron) remains untouched and continues to own the current
product surface.

## What it does

- Opens a single `960x640` window titled `Pi (Linux)` with a minimal static page in `web/`.
- Enforces a single app instance with `tauri-plugin-single-instance`. A second launch asks the
  existing instance to unminimize, show, and focus its main window, then exits cleanly before
  starting another `pi-core`.
- Starts `pi-core` as a child process during app setup and resolves its Unix socket path the same
  way `pi-core` does:
  - `PI_CORE_SOCKET` when set;
  - otherwise `$XDG_RUNTIME_DIR/pi-core/pi-core.sock` when that runtime directory exists;
  - otherwise `/tmp/pi-core-<uid>/pi-core.sock`.
- Passes `--socket <path>` and, when `PI_CORE_DATA_DIR` or `PI_APP_USER_DATA_DIR` is set,
  `--data-dir <path>`.
- Exposes the Tauri command `ping_pi_core`, which performs the JSON-RPC `hello`
  (`protocolVersion: 1`) handshake followed by `ping` over NDJSON on the Unix socket and returns
  `pong`, the socket path, core version, protocol version, and message limit.
- Shuts `pi-core` down gracefully on `RunEvent::ExitRequested`, `RunEvent::Exit`, and `Drop`:
  sends `SIGTERM`, waits up to 3 seconds for a clean exit, and falls back to `SIGKILL` plus
  `wait()` so no orphaned child remains.

## Node distribution decision (v1)

For this minimal shell, `pi-core` runs on the system Node binary found as `node` on `PATH`.
`PI_CORE_NODE_BIN` overrides that binary, and `PI_CORE_ENTRY` overrides the entry script path.
Without `PI_CORE_ENTRY`, the shell looks for `packages/pi-core/dist/cli.js` walking up from the
executable location and the current working directory, which covers dev and release builds run
from this repository.

Bundling a Node runtime inside the Linux package is intentionally left to Task 13; until then
the shell requires Node >= 22 and a built `packages/pi-core/dist/cli.js`.

## Build and run on Linux

Prerequisites are the repository Node/pnpm toolchain, Rust, and the Tauri v2 Linux development
libraries (including `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, and `libxdo-dev`). The Tauri crates
are pinned to the latest 2.x releases compatible with the Rust 1.85.1 toolchain, and
`src-tauri/Cargo.lock` locks transitive crates to Rust 1.85-compatible versions.

```sh
pnpm --filter @pi-gui/pi-core build
cargo build --release --manifest-path apps/linux/src-tauri/Cargo.toml
./apps/linux/src-tauri/target/release/pi-gui-linux
```

Useful environment variables while running:

```sh
PI_CORE_NODE_BIN=/path/to/node \
PI_CORE_ENTRY=/workspace/pi-gui/packages/pi-core/dist/cli.js \
PI_APP_USER_DATA_DIR=/tmp/pi-gui-data \
PI_CORE_SOCKET=/tmp/pi-gui-run/pi-core.sock \
./apps/linux/src-tauri/target/release/pi-gui-linux
```

Workspace scripts mirror the Cargo commands:

- `pnpm --filter @pi-gui/linux typecheck`: `cargo check`
- `pnpm --filter @pi-gui/linux build` / `tauri:build`: release binary build without bundling
- `pnpm --filter @pi-gui/linux test`: Rust unit and real `pi-core` integration tests

The `tauri:dev` script runs the shell in debug mode. Packaging/bundling is out of scope for
Task 08; `bundle.active` is `false` in `src-tauri/tauri.conf.json`.
