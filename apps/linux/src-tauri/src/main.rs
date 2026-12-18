use std::path::Path;

fn should_disable_dmabuf_renderer(env_already_set: bool, dri_exists: bool) -> bool {
    !env_already_set && !dri_exists
}

fn main() {
    if should_disable_dmabuf_renderer(
        std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some(),
        Path::new("/dev/dri").exists(),
    ) {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    pi_gui_linux::run();
}

#[cfg(test)]
mod tests {
    use super::should_disable_dmabuf_renderer;

    #[test]
    fn disables_dmabuf_only_when_unset_and_no_dri_device() {
        assert!(should_disable_dmabuf_renderer(false, false));
        assert!(!should_disable_dmabuf_renderer(true, false));
        assert!(!should_disable_dmabuf_renderer(false, true));
        assert!(!should_disable_dmabuf_renderer(true, true));
    }
}
