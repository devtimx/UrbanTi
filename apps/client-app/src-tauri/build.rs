fn main() {
    // Registers the custom commands so the ACL grants each explicitly instead
    // of allowing every command to the webview.
    let attributes = tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "print_escpos",
        "prepare_snapshot_path",
        "read_database_snapshot",
        "replace_local_database",
    ]));
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
