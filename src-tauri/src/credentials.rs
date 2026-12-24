// 安全凭据存储：对齐 Electron 版 safeStorage（DPAPI）。
// Windows 上用 CryptProtectData/CryptUnprotectData 加密 API Key 后 base64 落盘。
use std::fs;

use serde_json::{json, Map, Value};

use crate::state::AppState;

fn credentials_path(state: &AppState) -> std::path::PathBuf {
    state.state_dir.parent().unwrap_or(&state.state_dir).join("secure-credentials.json")
}

#[cfg(windows)]
mod dpapi {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CryptProtectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptProtectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
            .map_err(|error| format!("DPAPI 加密失败：{error}"))?;
        }
        let result = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(windows::Win32::Foundation::HLOCAL(output.pbData as *mut _));
        }
        Ok(result)
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
            .map_err(|error| format!("DPAPI 解密失败：{error}"))?;
        }
        let result = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(windows::Win32::Foundation::HLOCAL(output.pbData as *mut _));
        }
        Ok(result)
    }
}

fn read_stored(state: &AppState) -> Map<String, Value> {
    fs::read_to_string(credentials_path(state))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn decrypt_keys(stored: &Map<String, Value>) -> std::collections::HashMap<String, String> {
    let mut keys = std::collections::HashMap::new();
    if let Some(entries) = stored.get("modelApiKeys").and_then(|value| value.as_object()) {
        for (id, encrypted) in entries {
            if let Some(text) = encrypted.as_str() {
                if let Ok(bytes) = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, text) {
                    #[cfg(windows)]
                    if let Ok(plain) = dpapi::unprotect(&bytes) {
                        keys.insert(id.clone(), String::from_utf8_lossy(&plain).to_string());
                        continue;
                    }
                    // 非 Windows 或解密失败：按明文兜底。
                    keys.insert(id.clone(), String::from_utf8_lossy(&bytes).to_string());
                }
            }
        }
    }
    keys
}

/// 供其他模块读取已解密的全量 API Key 映射（对齐 Electron 主进程 readSecureCredentials）。
pub(crate) fn model_api_keys(state: &AppState) -> std::collections::HashMap<String, String> {
    decrypt_keys(&read_stored(state))
}

#[tauri::command]
pub fn credentials_get_model_api_key(state: tauri::State<AppState>, connection_id: String) -> Result<String, String> {
    Ok(decrypt_keys(&read_stored(&state)).get(&connection_id).cloned().unwrap_or_default())
}

#[tauri::command]
pub fn credentials_set_model_api_key(state: tauri::State<AppState>, connection_id: String, api_key: String) -> Result<bool, String> {
    let mut stored = read_stored(&state);
    let mut entries: Map<String, Value> = stored
        .get("modelApiKeys")
        .and_then(|value| value.as_object())
        .cloned()
        .unwrap_or_default();
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        entries.remove(&connection_id);
    } else {
        #[cfg(windows)]
        let encrypted = dpapi::protect(trimmed.as_bytes())?;
        #[cfg(not(windows))]
        let encrypted = trimmed.as_bytes().to_vec();
        entries.insert(
            connection_id,
            json!(base64::Engine::encode(&base64::engine::general_purpose::STANDARD, encrypted)),
        );
    }
    if entries.is_empty() {
        let _ = fs::remove_file(credentials_path(&state));
        return Ok(true);
    }
    stored.insert("modelApiKeys".into(), Value::Object(entries));
    if let Some(parent) = credentials_path(&state).parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(credentials_path(&state), serde_json::to_string_pretty(&Value::Object(stored)).unwrap_or_default())
        .map_err(|error| error.to_string())?;
    Ok(true)
}