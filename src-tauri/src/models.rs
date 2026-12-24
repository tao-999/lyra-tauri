// 模型服务交互：本地模型发现、上下文窗口探测、在线状态检查。
// 对齐 Electron 版 models.ts 的 discoverLocalModels / inspectModelContext / checkModelsOnline。
use serde_json::{json, Value};

fn normalize_base_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

fn online_key(base_url: &str, model: &str) -> String {
    format!("{}::{}", base_url.trim().trim_end_matches('/'), model)
}

fn api_key_for(model: &Value) -> Option<String> {
    model
        .get("apiKey")
        .and_then(|value| value.as_str())
        .map(str::to_string)
        .filter(|key| !key.trim().is_empty())
}

async fn fetch_models(base_url: &str, api_key: Option<&str>) -> Result<Vec<Value>, String> {
    let url = format!("{}/models", normalize_base_url(base_url));
    // no_proxy：对齐 Electron 版 fetch（不读环境变量代理），本地端点不走 Clash。
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .no_proxy()
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client.get(&url);
    if let Some(key) = api_key {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let body: Value = response.json().await.map_err(|error| error.to_string())?;
    Ok(body
        .get("data")
        .and_then(|value| value.as_array())
        .cloned()
        .unwrap_or_default())
}

// ── 模型能力（对齐 Electron 版 model-capabilities.ts）──────────────────────────
// Strata / llama.cpp 写在 modalities.vision 或 architecture.input_modalities，
// LM Studio 写在 capabilities。拿不到就返回 None（未知），不当成不支持。

/// 模板里可能出现的思考档位词汇；'on' 不是档位，识别时剔除。
const EFFORT_VOCABULARY: [&str; 6] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/// 从本地服务 chat template 里解析 reasoning_effort 的合法档位集合：
/// Qwen 系模板用 `reasoning_effort not in (...)` 做校验，raise_exception 文案里
/// 也会枚举合法值。解析不出返回 None（未知），调用方回退模型名匹配。
pub fn extract_reasoning_effort_options(metadata: &Value) -> Option<Vec<String>> {
    let template = metadata.get("chat_template").and_then(Value::as_str)?;
    if template.trim().is_empty() {
        return None;
    }
    let mut candidates: Vec<String> = Vec::new();
    let validation = regex::Regex::new(r"reasoning_effort\s+(?:not\s+)?in\s*\(([^)]*)\)").unwrap();
    if let Some(caps) = validation.captures(template) {
        let tokens = regex::Regex::new("'([^']+)|\"([^\"]+)\"").unwrap();
        for token in tokens.captures_iter(caps.get(1).map(|value| value.as_str()).unwrap_or_default()) {
            candidates.push(
                token
                    .get(1)
                    .or_else(|| token.get(2))
                    .map(|value| value.as_str())
                    .unwrap_or_default()
                    .to_string(),
            );
        }
    }
    if candidates.is_empty() {
        let message = regex::Regex::new(r"Supported efforts are ([^.'\n]+)").unwrap();
        if let Some(caps) = message.captures(template) {
            let list = caps.get(1).map(|value| value.as_str()).unwrap_or_default();
            for part in list.replace(" and ", ",").split(',') {
                candidates.push(part.to_string());
            }
        }
    }
    let mut options: Vec<String> = Vec::new();
    for candidate in &candidates {
        let value = candidate.trim().to_lowercase();
        if EFFORT_VOCABULARY.contains(&value.as_str()) && !options.contains(&value) {
            options.push(value);
        }
    }
    if options.is_empty() { None } else { Some(options) }
}

/// 从模型元数据判断图片输入能力（对齐 extractVisionSupport）。
pub fn extract_vision_support(metadata: &Value) -> Option<bool> {
    if let Some(vision) = metadata.pointer("/modalities/vision").and_then(Value::as_bool) {
        return Some(vision);
    }
    if let Some(vision) = metadata.pointer("/capabilities/vision").and_then(Value::as_bool) {
        return Some(vision);
    }
    if let Some(vision) = metadata.get("supports_vision").and_then(Value::as_bool) {
        return Some(vision);
    }
    let input_modalities = metadata
        .pointer("/architecture/input_modalities")
        .or_else(|| metadata.get("input_modalities"));
    if let Some(items) = input_modalities.and_then(Value::as_array) {
        let pattern = regex::Regex::new(r"(?i)image|vision").unwrap();
        return Some(items.iter().any(|value| {
            value.as_str().map(|text| pattern.is_match(text)).unwrap_or(false)
        }));
    }
    // 带多模态 projector 文件的就是视觉模型。
    if metadata
        .get("mmproj")
        .and_then(Value::as_str)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
    {
        return Some(true);
    }
    None
}

fn model_option_from(entry: &Value, base_url: &str, source: &str) -> Value {
    let id = entry.get("id").and_then(|value| value.as_str()).unwrap_or_default();
    let mut option = json!({
        "id": format!("{base_url}::{id}"),
        "name": id,
        "provider": "openai",
        "baseUrl": base_url,
        "source": source
    });
    if let Some(vision) = extract_vision_support(entry) {
        option["supportsVision"] = json!(vision);
    }
    option
}

/// 探测一个 OpenAI 兼容端点，返回发现的模型清单。
async fn probe_open_ai_compatible(base_url: &str, source: &str) -> Vec<Value> {
    match fetch_models(base_url, None).await {
        Ok(entries) => entries
            .iter()
            .filter(|entry| entry.get("id").and_then(|value| value.as_str()).is_some())
            .map(|entry| model_option_from(entry, base_url, source))
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// 本地模型发现：与 Electron 版一致，探测 llama.cpp（127.0.0.1:8080）。
#[tauri::command]
pub async fn model_discover() -> Result<Vec<Value>, String> {
    let discovered = probe_open_ai_compatible("http://127.0.0.1:8080/v1", "llama.cpp").await;
    // 对齐 Electron 版 discoverLocalModels：LM Studio 不再探测，清单中亦不现其组；embedding 不进对话清单。
    Ok(discovered
        .into_iter()
        .filter(|option| {
            let name = option.get("name").and_then(Value::as_str).unwrap_or_default();
            !regex::Regex::new(r"(?i)(^|[-_/])(embed|embedding)([-_/]|$)").unwrap().is_match(name)
        })
        .collect())
}

/// 上下文窗口探测：读取 /v1/models 中该模型的 context_length / n_ctx。
#[tauri::command]
pub async fn model_context(model: Value) -> Result<Value, String> {
    let base_url = model
        .get("baseUrl")
        .and_then(|value| value.as_str())
        .ok_or("模型缺少 baseUrl")?;
    let model_name = model
        .get("model")
        .and_then(|value| value.as_str())
        .unwrap_or_default();
    let api_key = api_key_for(&model);
    match fetch_models(base_url, api_key.as_deref()).await {
        Ok(entries) => {
            for entry in &entries {
                if entry.get("id").and_then(|value| value.as_str()) == Some(model_name) {
                    let context_length = entry
                        .get("context_length")
                        .or_else(|| entry.pointer("/meta/n_ctx"))
                        .and_then(|value| value.as_u64());
                    // 对齐 Electron 版 inspectModelContext：始终返回具体数字（未知即 0）。
                    let resolved = context_length.unwrap_or(0);
                    let mut payload = json!({
                        "contextLength": resolved,
                        "maxContextLength": resolved,
                        "source": if context_length.is_some() { "服务端元数据" } else { "保守默认值" }
                    });
                    // 能力探测（对齐 extractVisionSupport / extractReasoningEffortOptions）：
                    // 拿不到就保持未知，不写入字段。
                    if let Some(vision) = extract_vision_support(entry) {
                        payload["supportsVision"] = json!(vision);
                    }
                    if let Some(options) = extract_reasoning_effort_options(entry) {
                        payload["reasoningOptions"] = json!(options);
                    }
                    return Ok(payload);
                }
            }
            Ok(json!({ "contextLength": 8192, "maxContextLength": 8192, "source": "保守默认值" }))
        }
        Err(error) => Err(error),
    }
}

/// 在线状态检查：对每个目标发一次轻量 /models 请求。
#[tauri::command]
pub async fn model_check_online(
    state: tauri::State<'_, crate::state::AppState>,
    targets: Vec<Value>,
) -> Result<std::collections::HashMap<String, bool>, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(2500))
        .no_proxy()
        .build()
        .map_err(|error| error.to_string())?;
    let api_keys = crate::credentials::model_api_keys(state.inner());
    // 按端点分组：同端点的多个目标只探一次，任一带 connectionId 即带 Bearer（对齐 bucket 逻辑）。
    let mut by_endpoint: std::collections::HashMap<String, Vec<Value>> = Default::default();
    for target in &targets {
        let base_url = target.get("baseUrl").and_then(Value::as_str).unwrap_or_default();
        let model_name = target.get("model").and_then(Value::as_str).unwrap_or_default();
        if base_url.is_empty() || model_name.is_empty() {
            continue;
        }
        by_endpoint
            .entry(format!("{}/models", normalize_base_url(base_url)))
            .or_default()
            .push(target.clone());
    }
    let mut results = std::collections::HashMap::new();
    for (url, bucket) in by_endpoint {
        let api_key = bucket.iter().find_map(|target| {
            let connection_id = target.get("connectionId").and_then(Value::as_str).unwrap_or_default();
            if connection_id.is_empty() {
                None
            } else {
                api_keys.get(connection_id).cloned()
            }
        });
        let mut request = client.get(&url);
        if let Some(key) = &api_key {
            request = request.bearer_auth(key);
        }
        // 关键对齐：在线 = 模型在服务端已加载清单里，而不是服务端口通不通。
        // 用户在 LM Studio/llama.cpp 装卸模型后，渲染层十秒轮询本接口即自动隐藏/显示。
        let loaded: Option<Vec<String>> = match request.send().await {
            Ok(response) if response.status().is_success() => response.json::<Value>().await.ok().map(|body| {
                body.get("data")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|entry| entry.get("id").and_then(Value::as_str))
                    .map(|id| id.to_lowercase())
                    .filter(|id| !id.is_empty())
                    .collect()
            }),
            _ => None,
        };
        for target in bucket {
            let base_url = target.get("baseUrl").and_then(Value::as_str).unwrap_or_default();
            let model_name = target.get("model").and_then(Value::as_str).unwrap_or_default();
            let online = loaded
                .as_ref()
                .map(|items| items.contains(&model_name.to_lowercase()))
                .unwrap_or(false);
            results.insert(online_key(base_url, model_name), online);
        }
    }
    Ok(results)
}