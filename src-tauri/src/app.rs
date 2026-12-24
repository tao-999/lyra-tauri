// 应用级 IPC：版本、单实例待取路径、外部打开与窗口控制。
use tauri::{AppHandle, State};

use crate::state::AppState;

#[tauri::command]
pub fn app_get_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub fn app_take_open_paths(state: State<AppState>) -> Vec<String> {
    std::mem::take(&mut *state.pending_open_paths.lock().unwrap())
}

#[tauri::command]
pub async fn app_open_external(app: AppHandle, url: String) -> Result<bool, String> {
    use tauri_plugin_opener::OpenerExt;
    let parsed = url.parse::<tauri::Url>().map_err(|error| error.to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Ok(false);
    }
    app.opener()
        .open_url(parsed.as_str(), None::<String>)
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn window_minimize(window: tauri::WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
pub fn window_toggle_maximize(window: tauri::WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
pub fn window_close(window: tauri::WebviewWindow) {
    let _ = window.close();
}