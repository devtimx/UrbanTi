fn main() {
    // Registers the custom `print_escpos` command so the ACL can grant it
    // explicitly through `allow-print-escpos` instead of allowing every command.
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(&["print_escpos"]));
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
