const statusEl = document.querySelector('[data-testid="pi-core-status"]');
const pingEl = document.querySelector('[data-testid="pi-core-ping"]');
const socketEl = document.querySelector('[data-testid="pi-core-socket"]');
const versionEl = document.querySelector('[data-testid="pi-core-version"]');
const button = document.querySelector('[data-testid="pi-core-reping"]');

async function pingPiCore() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) {
    statusEl.textContent = "Tauri IPC unavailable";
    pingEl.textContent = "error";
    document.body.dataset.piCoreStatus = "error";
    return;
  }
  button.disabled = true;
  statusEl.textContent = "connecting…";
  try {
    const result = await invoke("ping_pi_core");
    statusEl.textContent = result.pong ? `ready (${result.status})` : "unexpected response";
    pingEl.textContent = result.pong ? "pong" : "not pong";
    socketEl.textContent = result.socketPath;
    versionEl.textContent = `${result.coreVersion} (protocol v${result.protocolVersion})`;
    document.body.dataset.piCoreStatus = result.pong ? "ready" : "error";
    document.body.dataset.piCorePing = result.pong ? "pong" : "error";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    statusEl.textContent = `error: ${message}`;
    pingEl.textContent = "error";
    document.body.dataset.piCoreStatus = "error";
  } finally {
    button.disabled = false;
  }
}

button.addEventListener("click", () => {
  void pingPiCore();
});

void pingPiCore();
