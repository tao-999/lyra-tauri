// 生成图片的打开/定位/另存：local-file: URL → 磁盘路径。
use std::path::{Path, PathBuf};

use tauri::AppHandle;

/// 与 Electron 版 generatedImagePath 等价：local-file:///C:/... → C:\...\...
fn generated_image_path(source: &str) -> Result<PathBuf, String> {
    let Some(rest) = source.strip_prefix("local-file:") else {
        return Err("仅支持本地生成图片".to_string());
    };
    // rest 形如 ///C:/Users/... 或 //C:/...；先百分号解码，再剥掉前导斜杠。
    let decoded = percent_decode(rest);
    let trimmed = decoded.trim_start_matches('/');
    Ok(PathBuf::from(trimmed))
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut output: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                output.push(byte);
                index += 3;
                continue;
            }
        }
        output.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&output).into_owned()
}

#[tauri::command]
pub async fn images_open(app: AppHandle, source: String) -> Result<bool, String> {
    let path = generated_image_path(&source)?;
    if !path.exists() {
        return Err("图片文件不存在".to_string());
    }
    #[cfg(windows)]
    {
        // cmd /C 直接执行 png 路径会报「不是内部或外部命令」——png 不是可执行程序，
        // cmd 只会找 .exe/.bat/.cmd。必须经 start（ShellExecute）走文件关联唤起默认看图程序。
        let path_str = path.to_string_lossy().replace('/', "\\");
        eprintln!("[images_open] source={source} path={path_str}");
        let mut launcher = std::process::Command::new("cmd");
        crate::commands::no_console_window_std(&mut launcher);
        launcher
            .arg("/C")
            .arg("start")
            .arg("")
            .arg(&path_str)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    let _ = app;
    Ok(true)
}

#[tauri::command]
pub fn images_reveal(source: String) -> Result<bool, String> {
    let path = generated_image_path(&source)?;
    #[cfg(windows)]
    {
        // explorer /select 用反斜杠 + 引号最稳；正斜杠路径可能定位失败而打开默认文件夹。
        let path_str = path.to_string_lossy().replace('/', "\\");
        eprintln!("[images_reveal] source={source} path={path_str} exists={}", std::path::Path::new(&path_str).exists());
        // explorer /select：反斜杠 + 不加引号。手动加的引号会被 explorer 当成路径的一部分，
        // 导致找不到文件而回退打开「此电脑」；路径含空格时 Rust Command 会自动加外层引号。
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path_str))
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
pub async fn images_save_as(app: AppHandle, source: String, suggested_name: String) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    let source_path = generated_image_path(&source)?;
    if !source_path.exists() {
        return Err("图片文件不存在".to_string());
    }
    let default_name = if suggested_name.trim().is_empty() {
        source_path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "image.png".to_string())
    } else {
        suggested_name.clone()
    };
    let selected = {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_title("另存生成图片")
            .set_file_name(&default_name)
            .save_file(move |result| {
                let _ = sender.send(result);
            });
        receiver.await.map_err(|error| error.to_string())?
    };
    let Some(target) = selected else {
        return Ok(false);
    };
    std::fs::copy(&source_path, target.as_path().ok_or("无效路径")?).map_err(|error| error.to_string())?;
    Ok(true)
}

/// 供 lib.rs 的 local-file 协议处理器复用。
pub fn resolve_local_file_uri(uri: &str) -> Result<PathBuf, String> {
    let Some(rest) = uri.strip_prefix("local-file://") else {
        return Err(format!("非 local-file URI：{uri}"));
    };
    // 去掉查询串（revision 参数）。
    let path_part = rest.split('?').next().unwrap_or(rest);
    let decoded = percent_decode(path_part);
    Ok(PathBuf::from(decoded.trim_start_matches('/')))
}

/// 按扩展名给出 MIME。
pub fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .map(|value| value.to_string_lossy().to_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    }
}