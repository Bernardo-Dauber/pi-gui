import { spawn } from "node:child_process";

export interface OpenExternalOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

/**
 * Accept only absolute http(s) URLs, matching Electron's `parseExternalWebUrl`.
 * Returns the normalized URL or undefined for unsupported/malformed input.
 */
export function parseExternalWebUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function defaultOpenExternalCommand(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "open";
  if (platform === "win32") return "rundll32";
  return "xdg-open";
}

/**
 * Open an external http(s) URL without a shell. The Tauri Linux shell can point
 * `PI_CORE_OPEN_EXTERNAL_BIN` at a test helper or set
 * `PI_CORE_OPEN_EXTERNAL_DRY_RUN=1` to validate without launching a browser.
 */
export async function openExternalUrl(
  raw: string,
  options: OpenExternalOptions = {},
): Promise<void> {
  const url = parseExternalWebUrl(raw);
  if (!url) throw new Error(`Refusing to open unsupported URL: ${raw}`);
  const env = options.env ?? process.env;
  if (env.PI_CORE_OPEN_EXTERNAL_DRY_RUN?.trim() === "1") return;
  const platform = options.platform ?? process.platform;
  const override = env.PI_CORE_OPEN_EXTERNAL_BIN?.trim();
  const command = override || defaultOpenExternalCommand(platform);
  const args = !override && platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawn(command, args, {
      stdio: "ignore",
      detached: true,
      shell: false,
      env: { ...process.env, ...env },
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to open external URL with ${command}: ${error.message}`));
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}
