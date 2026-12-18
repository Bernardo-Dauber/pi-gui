//! POSIX `PATH` augmentation matching `apps/desktop/scripts/augment-path.cjs`.
//!
//! A desktop launcher can hand the shell a minimal PATH, which would hide
//! npm-global, Homebrew or `~/.local/bin` tools from pi-core and editors.

use std::env;

/// Computes the augmented PATH without mutating the process environment.
///
/// `exists` is injected so tests can state whether `~/.local/bin` exists.
pub fn augment_posix_path(
    current_path: &str,
    home_dir: Option<&str>,
    exists: impl Fn(&str) -> bool,
) -> (bool, String) {
    let local_bin = home_dir.map(|home| format!("{home}/.local/bin"));
    let extra_entries: Vec<String> = [
        Some("/opt/homebrew/bin".to_string()),
        Some("/usr/local/bin".to_string()),
        home_dir.map(|home| format!("{home}/.npm-global/bin")),
        local_bin.filter(|path| exists(path)),
    ]
    .into_iter()
    .flatten()
    .collect();

    let existing: std::collections::HashSet<&str> = current_path.split(':').collect();
    let missing: Vec<&str> = extra_entries
        .iter()
        .map(String::as_str)
        .filter(|entry| !existing.contains(entry))
        .collect();
    if missing.is_empty() {
        return (false, current_path.to_string());
    }

    let mut entries: Vec<&str> = missing;
    if !current_path.is_empty() {
        entries.push(current_path);
    }
    (true, entries.join(":"))
}

/// Applies PATH augmentation to this process so child processes inherit it.
pub fn apply_path_augmentation() {
    let current = env::var("PATH").unwrap_or_default();
    let home = env::var("HOME").ok();
    let (changed, next) = augment_posix_path(&current, home.as_deref(), |path| {
        std::path::Path::new(path).is_dir()
    });
    if changed {
        env::set_var("PATH", next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepends_missing_entries_in_order() {
        let (changed, path) = augment_posix_path("/usr/bin:/bin", Some("/home/dev"), |_| false);
        assert!(changed);
        assert_eq!(
            path,
            "/opt/homebrew/bin:/usr/local/bin:/home/dev/.npm-global/bin:/usr/bin:/bin"
        );
    }

    #[test]
    fn deduplicates_entries_already_on_path() {
        let current = "/opt/homebrew/bin:/usr/bin:/home/dev/.local/bin";
        let (changed, path) = augment_posix_path(current, Some("/home/dev"), |_| true);
        assert!(changed);
        assert_eq!(
            path,
            "/usr/local/bin:/home/dev/.npm-global/bin:/opt/homebrew/bin:/usr/bin:/home/dev/.local/bin"
        );
        let (unchanged, same) =
            augment_posix_path(&path, Some("/home/dev"), |_| true);
        assert!(!unchanged);
        assert_eq!(same, path);
    }

    #[test]
    fn only_includes_local_bin_when_it_exists() {
        let (_, missing) = augment_posix_path("/usr/bin", Some("/home/dev"), |_| false);
        assert!(!missing.contains("/home/dev/.local/bin"));
        let (_, present) = augment_posix_path("/usr/bin", Some("/home/dev"), |_| true);
        assert!(present.contains("/home/dev/.local/bin"));
    }

    #[test]
    fn omits_home_relative_entries_without_home() {
        let (changed, path) = augment_posix_path("/usr/bin", None, |_| true);
        assert!(changed);
        assert_eq!(path, "/opt/homebrew/bin:/usr/local/bin:/usr/bin");
        assert!(!path.contains("undefined"));
    }

    #[test]
    fn empty_current_path_does_not_trailing_separator() {
        let (changed, path) = augment_posix_path("", Some("/home/dev"), |_| false);
        assert!(changed);
        assert_eq!(
            path,
            "/opt/homebrew/bin:/usr/local/bin:/home/dev/.npm-global/bin"
        );
    }
}
