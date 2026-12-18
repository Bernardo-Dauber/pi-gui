type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export type UpdateCheckResult =
  | {
      readonly status: "up-to-date";
      readonly currentVersion: string;
      readonly latestVersion: string;
    }
  | {
      readonly status: "update-available";
      readonly currentVersion: string;
      readonly latestVersion: string;
      readonly releaseUrl: string;
    }
  | { readonly status: "error"; readonly message: string };

/** Manual update check backed by the Rust update checker. */
export function checkForUpdate(invoke: Invoke): Promise<UpdateCheckResult> {
  return invoke<UpdateCheckResult>("check_for_update_command");
}
