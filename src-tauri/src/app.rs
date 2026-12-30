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

/// 可更新版本列表：拉取 GitHub releases，返回新于当前版本的版本号（新到旧）。
#[tauri::command]
pub async fn app_update_versions(app: AppHandle) -> Result<Vec<String>, String> {
    let current = parse_version(&app.package_info().version.to_string());
    let client = reqwest::Client::new();
    // GitHub API 强制要求 User-Agent 头，reqwest 默认不带，缺失会直接 403。
    let api = client
        .get("https://api.github.com/repos/tao-999/lyra-tauri/releases")
        .header("User-Agent", "lyra-updater")
        .send()
        .await;
    if let Ok(resp) = api {
        if resp.status().is_success() {
            if let Ok(releases) = resp.json::<Vec<serde_json::Value>>().await {
                let mut versions: Vec<(String, (u64, u64, u64))> = Vec::new();
                for release in releases {
                    let Some(tag) = release.get("tag_name").and_then(|value| value.as_str()) else {
                        continue;
                    };
                    let version = tag.trim_start_matches("v").to_string();
                    if let (Some(candidate), Some(base)) = (parse_version(&version), current) {
                        if candidate > base && !versions.iter().any(|(name, _)| name == &version) {
                            versions.push((version, candidate));
                        }
                    }
                }
                if !versions.is_empty() {
                    versions.sort_by(|left, right| right.1.cmp(&left.1));
                    return Ok(versions.into_iter().map(|(version, _)| version).collect());
                }
            }
        }
    }
    // 兜底：API 不可达时改读 latest.json（github.com 域名，无需 User-Agent）。
    let manifest: serde_json::Value = client
        .get("https://github.com/tao-999/lyra-tauri/releases/latest/download/latest.json")
        .send()
        .await
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let version = manifest
        .get("version")
        .and_then(|value| value.as_str())
        .map(str::to_string)
        .ok_or_else(|| "latest.json 缺少 version 字段".to_string())?;
    if let (Some(candidate), Some(base)) = (parse_version(&version), current) {
        if candidate > base {
            return Ok(vec![version]);
        }
    }
    Ok(Vec::new())
}

fn parse_version(value: &str) -> Option<(u64, u64, u64)> {
    let parts: Vec<&str> = value.trim_start_matches("v").split(".").collect();
    if parts.len() != 3 {
        return None;
    }
    Some((
        parts[0].parse().ok()?,
        parts[1].parse().ok()?,
        parts[2].parse().ok()?,
    ))
}

/// 安装指定版本：拉取该版本 latest.json、restore 出 Update 后下载验签并运行安装器。
#[tauri::command]
pub async fn app_install_version(app: AppHandle, version: String) -> Result<bool, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|error| error.to_string())?;
    let manifest_url = format!(
        "https://github.com/tao-999/lyra-tauri/releases/download/v{}/latest.json",
        version
    );
    let raw: serde_json::Value = reqwest::get(&manifest_url)
        .await
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let Some(update) = updater.restore_update(raw).map_err(|error| error.to_string())? else {
        return Ok(false);
    };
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
