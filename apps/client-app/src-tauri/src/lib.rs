mod printer;

/// Application entry point shared by desktop and mobile targets. Local SQLite
/// access goes through `tauri-plugin-sql`; RAW ESC/POS printing through the
/// validated `print_escpos` command.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_sql::Builder::default().build())
        .invoke_handler(tauri::generate_handler![printer::print_escpos])
        .run(tauri::generate_context!())
        .expect("error while running UrbanTi");
}
