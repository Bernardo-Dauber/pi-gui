use std::path::PathBuf;

fn main() {
    // tauri::generate_context! embeds frontendDist at compile time. Keep the directory
    // present for cargo-only checks before the renderer has been built.
    let dist = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist");
    if !dist.exists() {
        std::fs::create_dir_all(&dist).expect("create renderer dist directory");
    }
    tauri_build::build();
}
