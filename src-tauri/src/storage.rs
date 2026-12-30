// 持久化状态与会话分片存储：与 Electron 版 conversation-storage.ts 同构，
// 目录布局、meta.json/messages 分片格式完全一致，两个版本可互读。
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::state::{safe_segment, AppState};

const PERSISTED_STATE_NAME: &str = "local-agent-studio";

fn persisted_state_path(state: &AppState) -> PathBuf {
    state.state_dir.join(format!("{PERSISTED_STATE_NAME}.json"))
}

fn conversation_directory(root: &Path, conversation_id: &str) -> PathBuf {
    root.join(safe_segment(conversation_id))
}

fn metadata_path(root: &Path, conversation_id: &str) -> PathBuf {
    conversation_directory(root, conversation_id).join("meta.json")
}

fn message_path(root: &Path, conversation_id: &str, message_id: &str) -> PathBuf {
    conversation_directory(root, conversation_id)
        .join("messages")
        .join(format!("{}.json", safe_segment(message_id)))
}

fn write_json_atomic(target: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = format!(
        "{}.{}.{}.tmp",
        target.display(),
        std::process::id(),
        crate::state::now_ms()
    );
    fs::write(&temporary, value.to_string()).map_err(|error| error.to_string())?;
    match fs::rename(&temporary, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(target);
            fs::rename(&temporary, target).map_err(|error| error.to_string())
        }
    }
}

fn read_json(target: &Path) -> Option<Value> {
    fs::read_to_string(target).ok().and_then(|raw| serde_json::from_str(&raw).ok())
}

/// 读取持久化状态：与 Electron 版 readPersistedStateWithConversations 等价——
/// 旧版整库会话一次性迁入分片目录并瘦身主文件；否则把分片会话合并进返回值。
#[tauri::command]
pub fn persistence_get(state: tauri::State<AppState>, name: String) -> Result<Option<String>, String> {
    if name != PERSISTED_STATE_NAME {
        return Err("未知的持久化状态名称".into());
    }
    let path = persisted_state_path(&state);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return Ok(None),
    };
    let mut envelope: Map<String, Value> =
        serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let state_object = envelope
        .get("state")
        .and_then(|value| value.as_object())
        .cloned()
        .ok_or_else(|| "持久化状态格式错误".to_string())?;

    // 旧版整库会话迁移。
    if let Some(conversations) = state_object.get("conversations").and_then(|value| value.as_array()) {
        for conversation in conversations {
            save_conversation_snapshot(&state.conversations_dir, conversation)?;
        }
        let mut compacted = state_object.clone();
        compacted.remove("conversations");
        envelope.insert("state".into(), Value::Object(compacted));
        write_json_atomic(&path, &Value::Object(envelope.clone()))?;
    }

    // 合并分片会话后返回。
    let conversations = load_conversations(&state.conversations_dir);
    let mut merged = state_object;
    merged.insert("conversations".into(), Value::Array(conversations));
    envelope.insert("state".into(), Value::Object(merged));
    Ok(Some(Value::Object(envelope).to_string()))
}

#[tauri::command]
pub fn persistence_set(state: tauri::State<AppState>, name: String, value: String) -> Result<bool, String> {
    if name != PERSISTED_STATE_NAME {
        return Err("未知的持久化状态名称".into());
    }
    // 校验 JSON 合法性后原子写入。
    let parsed = serde_json::from_str::<Value>(&value).map_err(|error| error.to_string())?;
    write_json_atomic(&persisted_state_path(&state), &parsed)?;
    Ok(true)
}

#[tauri::command]
pub fn persistence_remove(state: tauri::State<AppState>, name: String) -> Result<bool, String> {
    if name != PERSISTED_STATE_NAME {
        return Err("未知的持久化状态名称".into());
    }
    let _ = fs::remove_file(persisted_state_path(&state));
    let _ = fs::remove_dir_all(&state.conversations_dir);
    Ok(true)
}

/// Electron 版是 sendSync；Tauri 侧异步落盘（渲染层不消费返回值）。
#[tauri::command]
pub async fn persistence_flush(state: tauri::State<'_, AppState>, name: String, value: String) -> Result<bool, String> {
    persistence_set_inner(&state, name, value)
}

fn persistence_set_inner(state: &AppState, name: String, value: String) -> Result<bool, String> {
    if name != PERSISTED_STATE_NAME {
        return Err("未知的持久化状态名称".into());
    }
    let parsed = serde_json::from_str::<Value>(&value).map_err(|error| error.to_string())?;
    write_json_atomic(&persisted_state_path(state), &parsed)?;
    Ok(true)
}

fn save_conversation_snapshot(root: &Path, conversation: &Value) -> Result<(), String> {
    let id = conversation
        .get("id")
        .and_then(|value| value.as_str())
        .ok_or_else(|| "会话缺少 id".to_string())?;
    let directory = conversation_directory(root, id);
    fs::create_dir_all(directory.join("messages")).map_err(|error| error.to_string())?;
    if let Some(messages) = conversation.get("messages").and_then(|value| value.as_array()) {
        for message in messages {
            let message_id = message
                .get("id")
                .and_then(|value| value.as_str())
                .ok_or_else(|| "消息缺少 id".to_string())?;
            write_json_atomic(&message_path(root, id, message_id), message)?;
        }
    }
    let mut metadata = conversation.as_object().cloned().unwrap_or_default();
    metadata.remove("messages");
    let message_ids: Vec<Value> = conversation
        .get("messages")
        .and_then(|value| value.as_array())
        .map(|messages| {
            messages
                .iter()
                .filter_map(|message| message.get("id").cloned())
                .collect()
        })
        .unwrap_or_default();
    metadata.insert("messageIds".into(), Value::Array(message_ids));
    write_json_atomic(&metadata_path(root, id), &Value::Object(metadata))
}

fn load_conversations(root: &Path) -> Vec<Value> {
    let mut conversations: Vec<Value> = Vec::new();
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(_) => return conversations,
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let metadata = match read_json(&entry.path().join("meta.json")) {
            Some(metadata) => metadata,
            None => continue,
        };
        if metadata.get("id").and_then(|value| value.as_str()).is_none() {
            continue;
        }
        let mut messages: Vec<Value> = Vec::new();
        if let Some(ids) = metadata.get("messageIds").and_then(|value| value.as_array()) {
            for id in ids.iter().filter_map(|value| value.as_str()) {
                if let Some(message) = read_json(&message_path(root, entry.file_name().to_string_lossy().as_ref(), id)) {
                    messages.push(message);
                }
            }
        }
        let mut conversation = metadata.as_object().cloned().unwrap_or_default();
        conversation.remove("messageIds");
        conversation.insert("messages".into(), Value::Array(messages));
        conversations.push(Value::Object(conversation));
    }
    conversations.sort_by(|left, right| {
        right
            .get("updatedAt")
            .and_then(|value| value.as_u64())
            .unwrap_or(0)
            .cmp(&left.get("updatedAt").and_then(|value| value.as_u64()).unwrap_or(0))
    });
    conversations
}

#[tauri::command]
pub fn conversations_upsert_metadata(state: tauri::State<AppState>, conversation: Value) -> Result<bool, String> {
    let id = conversation
        .get("id")
        .and_then(|value| value.as_str())
        .ok_or_else(|| "会话缺少 id".to_string())?;
    let current = read_json(&metadata_path(&state.conversations_dir, id));
    let message_ids = current
        .as_ref()
        .and_then(|value| value.get("messageIds").cloned())
        .unwrap_or_else(|| json!([]));
    let mut metadata = conversation.as_object().cloned().unwrap_or_default();
    metadata.insert("messageIds".into(), message_ids);
    write_json_atomic(&metadata_path(&state.conversations_dir, id), &Value::Object(metadata))?;
    Ok(true)
}

#[tauri::command]
pub fn conversations_upsert_message(
    state: tauri::State<AppState>,
    conversation_id: String,
    message: Value,
    updated_at: u64,
) -> Result<bool, String> {
    let message_id = message
        .get("id")
        .and_then(|value| value.as_str())
        .ok_or_else(|| "消息缺少 id".to_string())?;
    write_json_atomic(
        &message_path(&state.conversations_dir, &conversation_id, message_id),
        &message,
    )?;
    if let Some(mut current) = read_json(&metadata_path(&state.conversations_dir, &conversation_id)) {
        let mut message_ids: Vec<Value> = current
            .get("messageIds")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default();
        if !message_ids.iter().any(|value| value.as_str() == Some(message_id)) {
            message_ids.push(json!(message_id));
        }
        if let Some(object) = current.as_object_mut() {
            object.insert("messageIds".into(), Value::Array(message_ids));
            object.insert("updatedAt".into(), json!(updated_at));
        }
        write_json_atomic(&metadata_path(&state.conversations_dir, &conversation_id), &current)?;
    }
    Ok(true)
}

#[tauri::command]
pub fn conversations_delete(state: tauri::State<AppState>, conversation_id: String) -> Result<bool, String> {
    let _ = fs::remove_dir_all(conversation_directory(&state.conversations_dir, &conversation_id));
    Ok(true)
}

/// 打开会话缓存目录（app:openConversationCache）：在资源管理器中打开缓存文件夹。
#[tauri::command]
pub fn app_open_conversation_cache(state: tauri::State<AppState>) -> Result<String, String> {
    fs::create_dir_all(&state.state_dir).map_err(|error| error.to_string())?;
    #[cfg(windows)]
    {
        // explorer 打开文件夹：不手动加引号（含空格时 Rust Command 自动加外层引号）。
        let path_str = state.state_dir.to_string_lossy().replace('/', std::path::MAIN_SEPARATOR_STR);
        std::process::Command::new("explorer")
            .arg(path_str)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(state.state_dir.display().to_string())
}