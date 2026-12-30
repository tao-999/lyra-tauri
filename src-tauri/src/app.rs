// 应用级 IPC：版本、单实例待取路径、外部打开与窗口控制。
use tauri::{AppHandle, State};

use crate::state::{AppState, emit_event};
use serde_json::json;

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

/// 用户点击「安装更新」：重新拉清单、下载安装包、验签并运行安装器。
/// Windows 上安装器成功启动后应用退出（插件内置行为）。
#[tauri::command]
pub async fn app_install_update(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    let Some(update) = update else {
        return Ok(false);
    };
    let version = update.version.clone();
    let mut last_percent = 0u64;
    let mut downloaded_total = 0u64;
    update
        .download_and_install(
            |chunk_len, total| {
                // 插件回调给的是本次分片大小，需自行累计才是已下载总量。
                downloaded_total += chunk_len as u64;
                if let Some(total) = total {
                    let percent = ((downloaded_total * 100) / total.max(1)).min(100) as u64;
                    if percent != last_percent {
                        last_percent = percent;
                        emit_event(
                            &app,
                            "app:updateProgress",
                            json!({ "version": version.clone(), "percent": percent }),
                        );
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|error| error.to_string())?;
    Ok(true)
}