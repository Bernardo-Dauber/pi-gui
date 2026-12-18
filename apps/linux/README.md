# Pi Linux shell (Tauri v2)

This workspace is the Task 09 Linux port surface: a Tauri v2 shell that supervises `pi-core`,
maintains a persistent bi-directional JSON-RPC connection to it, exposes the `window.piApp`
bridge for the React renderer, and loads the existing desktop UI from a pure Vite build.
`apps/desktop` (Electron) remains the current product surface and is not modified for the port.

## What it does

- Builds the desktop React renderer with Vite (`apps/linux/vite.config.mjs`) into `apps/linux/dist`,
  reusing `@vitejs/plugin-react` and the path aliases from `apps/desktop/tsconfig.paths.json`.
- Loads `/src/main.tsx`, which installs the Tauri `window.piApp` bridge before starting the shared
  desktop renderer entry. The bridge is typed strictly as `PiDesktopApi` and routes state,
  sessions, workspaces, threads, streaming, composer, files/diffs/review, terminal, scheduled
  tasks and orchestration over `pi_core_invoke` to `pi-core`'s NDJSON JSON-RPC server.
  Capabilities deferred to Tasks 10-12 (native pickers, editors, notifications, clipboard image
  paste, external links) use clean typed stubs or no-ops.
- Starts `pi-core` during app setup, inheriting the shell environment so scripted-provider and
  test data-dir variables reach `pi-core`; `PI_CORE_SOCKET`, `PI_CORE_DATA_DIR` /
  `PI_APP_USER_DATA_DIR`, `PI_CORE_NODE_BIN` and `PI_CORE_ENTRY` configure the child as before.
- Keeps one persistent Unix-socket connection to `pi-core` with the `core.hello` handshake,
  concurrent request/response correlation by JSON-RPC id, and a background reader thread that
  forwards `pi-core` push notifications to the WebView as Tauri events. `ping_pi_core` and the
  generic `pi_core_invoke` / `pi_core_notify` commands all use this persistent client.
- Runs a frameless window (`decorations: false`) with the desktop custom title bar: minimize,
  maximize/unmaximize via `isMaximized`, close, maximized-state events, window-focused events and
  `data-tauri-drag-region` dragging. Close requests are intercepted to run the same pending draft
  flush handshake as Electron (`2000 ms` per-flush timeout, `5000 ms` hard timeout) before the
  window closes and `pi-core` shuts down cleanly with no orphaned process.
- Exposes `app_info` with platform `linux` and shell versions for `window.piApp`.

## Build and run on Linux

Prerequisites are the repository Node/pnpm toolchain, Rust, and the Tauri v2 Linux development
libraries (including `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, and `libxdo-dev`). The Tauri crates
are pinned to the latest 2.x releases compatible with the Rust 1.85.1 toolchain, and
`src-tauri/Cargo.lock` locks transitive crates to Rust 1.85-compatible versions.

```sh
pnpm --filter @pi-gui/pi-core build
pnpm --filter @pi-gui/linux build:renderer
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

Workspace scripts mirror the Cargo and Vite commands:

- `pnpm --filter @pi-gui/linux build:renderer`: pure Vite build into `apps/linux/dist`
- `pnpm --filter @pi-gui/linux typecheck`: TypeScript renderer typecheck and `cargo check`
- `pnpm --filter @pi-gui/linux build` / `tauri:build`: renderer build plus release binary build
- `pnpm --filter @pi-gui/linux test`: Rust unit and real `pi-core` integration tests

The `tauri:dev` script builds the renderer and runs the shell in debug mode.
Packaging/bundling is out of scope for Task 09; `bundle.active` is `false` in
`src-tauri/tauri.conf.json`.
