// Skill 导入：对话框选 .md，解析 name/description，返回 instructions 全文。
use serde_json::{json, Value};
use tauri::AppHandle;

#[tauri::command]
pub async fn skills_import(app: AppHandle) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("导入 SKILL.md")
        .add_filter("Skill Markdown", &["md"])
        .pick_file(move |selected| {
            let _ = sender.send(selected);
        });
    let Some(file) = receiver.await.map_err(|error| error.to_string())? else {
        return Ok(None);
    };
    let source_path = file.as_path().ok_or("无效路径")?.to_path_buf();
    let content = std::fs::read_to_string(&source_path).map_err(|error| error.to_string())?;
    let name_match = regex::Regex::new(r#"(?m)^name:\s*["']?(.+?)["']?\s*$"#)
        .map_err(|error| error.to_string())?
        .captures(&content)
        .and_then(|captures| captures.get(1))
        .map(|value| value.as_str().trim().to_string());
    let description_match = regex::Regex::new(r#"(?m)^description:\s*["']?(.+?)["']?\s*$"#)
        .map_err(|error| error.to_string())?
        .captures(&content)
        .and_then(|captures| captures.get(1))
        .map(|value| value.as_str().trim().to_string());
    let fallback_name = source_path
        .parent()
        .and_then(|parent| parent.file_name())
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "导入的 Skill".to_string());
    Ok(Some(json!({
        "sourcePath": source_path.display().to_string(),
        "name": name_match.unwrap_or(fallback_name),
        "description": description_match.unwrap_or_default(),
        "instructions": content
    })))
}