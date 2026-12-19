#[tauri::command]
fn log_to_file(level: String, message: String) {
    match level.to_uppercase().as_str() {
        "TRACE" => log::trace!(target: "frontend", "{}", message),
        "DEBUG" => log::debug!(target: "frontend", "{}", message),
        "WARN" => log::warn!(target: "frontend", "{}", message),
        "ERROR" => log::error!(target: "frontend", "{}", message),
        "CRASH" => log::error!(target: "frontend", "CRASH: {}", message),
        "REJECTION" => log::warn!(target: "frontend", "UNHANDLED REJECTION: {}", message),
        _ => log::info!(target: "frontend", "{}", message),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_sql::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .max_file_size(5_000_000)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![log_to_file])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
