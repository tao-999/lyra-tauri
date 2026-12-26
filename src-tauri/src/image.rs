// 图片生成 IPC：串行队列 + ComfyUI /prompt 提交、/history 轮询、产出落盘。
// 事件通道 image:event，类型 status/reasoning/chunk/prompt/progress/done/error。
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::state::{emit_event, now_ms, AppState};

fn image_queue() -> &'static Mutex<VecDeque<Value>> {
    static QUEUE: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn image_processing() -> &'static AtomicBool {
    static PROCESSING: OnceLock<AtomicBool> = OnceLock::new();
    PROCESSING.get_or_init(|| AtomicBool::new(false))
}

/// lib.rs 启动时注入的共享状态：后台工作循环不依赖命令参数的生命周期。
static SHARED_STATE: OnceLock<AppState> = OnceLock::new();

fn shared_state() -> &'static AppState {
    SHARED_STATE.get().expect("AppState 未初始化")
}

pub fn set_shared_state(state: AppState) {
    let _ = SHARED_STATE.set(state);
}

fn send(app: &AppHandle, request_id: &str, payload: Value) {
    let mut event = payload;
    if let Some(object) = event.as_object_mut() {
        object.insert("requestId".into(), json!(request_id));
    }
    emit_event(app, "image:event", event);
}

/// 入队一个图片请求并驱动串行工作循环。chat/agent 的 generate_image 工具也走这里。
pub async fn enqueue(app: AppHandle, _state: &AppState, request: Value) -> Result<(), String> {
    let request_id = request
        .get("requestId")
        .and_then(Value::as_str)
        .ok_or("缺少 requestId")?
        .to_string();
    let _ = &request_id;
    image_queue().lock().unwrap().push_back(request);
    // 队列位置提示。
    let positions: Vec<Value> = image_queue()
        .lock()
        .unwrap()
        .iter()
        .map(|item| item.get("requestId").cloned().unwrap_or(json!("")))
        .collect();
    for (index, id) in positions.iter().enumerate() {
        if let Some(id) = id.as_str() {
            send(&app, id, json!({ "type": "status", "content": format!("已进入图片队列 · 前方 {} 项", index) }));
        }
    }
    maybe_process(app);
    Ok(())
}

fn maybe_process(app: AppHandle) {
    if image_processing().swap(true, Ordering::SeqCst) {
        return;
    }
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            // 先取出再进循环体：MutexGuard 不能跨 await 存活。
            let request = { image_queue().lock().unwrap().pop_front() };
            let Some(request) = request else { break };
            let state = shared_state();
            let request_id = request
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            *state.active_image_request.lock().unwrap() = Some(request_id.clone());
            let result = process_image(&app_handle, state, &request).await;
            match result {
                Ok(images) => send(&app_handle, &request_id, json!({
                    "type": "done",
                    "images": images,
                    "imageTotal": images.len()
                })),
                Err(error) => send(&app_handle, &request_id, json!({ "type": "error", "content": error })),
            }
            *state.active_image_request.lock().unwrap() = None;
        }
        image_processing().store(false, Ordering::SeqCst);
    });
}
/// 配置节点映射对（id 与输入名都非空才算有效）。
fn config_node_pair(workflow: &Value, id_key: &str, name_key: &str) -> Option<(String, String)> {
    let id = workflow.get(id_key).and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty())?;
    let name = workflow.get(name_key).and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty())?;
    Some((id.to_string(), name.to_string()))
}

/// 自愈扫描：带数值 width/height 输入的节点（latent 类优先）——宽高注入目标。
fn find_numeric_size_node(nodes: &serde_json::Map<String, Value>) -> Option<String> {
    let has_numeric = |node: &Value| {
        let inputs = node.get("inputs").and_then(Value::as_object);
        let numeric = |name: &str| inputs.and_then(|map| map.get(name)).and_then(Value::as_f64).is_some();
        numeric("width") && numeric("height")
    };
    nodes
        .iter()
        .filter(|(_, node)| has_numeric(node))
        .find(|(_, node)| {
            node.get("class_type")
                .and_then(Value::as_str)
                .map(|class| class.to_lowercase().contains("latent"))
                .unwrap_or(false)
        })
        .or_else(|| nodes.iter().find(|(_, node)| has_numeric(node)))
        .map(|(id, _)| id.clone())
}

/// 自愈扫描：ResolutionSelector 式比例节点（字符串 aspect_ratio 输入 + 类/标题含 resolution/aspect/ratio）。
fn find_ratio_node(nodes: &serde_json::Map<String, Value>) -> Option<(String, String, Option<String>, Option<String>)> {
    nodes.iter().find_map(|(id, node)| {
        let inputs = node.get("inputs").and_then(Value::as_object)?;
        let aspect_key = inputs.keys().find(|key| {
            let lowered = key.to_lowercase();
            lowered == "aspect_ratio" || lowered == "aspectratio" || lowered == "ratio" || lowered == "aspect"
        })?.clone();
        let class = node.get("class_type").and_then(Value::as_str).unwrap_or_default().to_lowercase();
        let title = node.pointer("/_meta/title").and_then(Value::as_str).unwrap_or_default().to_lowercase();
        if !(class.contains("resolution")
            || class.contains("aspect")
            || class.contains("ratio")
            || title.contains("resolution")
            || title.contains("aspect")
            || title.contains("ratio"))
        {
            return None;
        }
        let megapixels_key = inputs.keys().find(|key| key.eq_ignore_ascii_case("megapixels")).cloned();
        let multiple_key = inputs.keys().find(|key| key.eq_ignore_ascii_case("multiple")).cloned();
        Some((id.clone(), aspect_key, megapixels_key, multiple_key))
    })
}

/// ResolutionSelector 的 COMBO 只接受 "16:9 (Widescreen)" 式完整标签；配置缓存缺失选项清单时
/// 模型只传 "16:9"——按内置规范清单前缀映射，避免 ComfyUI 因非法 COMBO 值拒绝整个工作流。
const RESOLUTION_SELECTOR_RATIOS: [&str; 8] = [
    "1:1 (Square)",
    "2:3 (Portrait Photo)",
    "3:2 (Photo)",
    "3:4 (Portrait Standard)",
    "4:3 (Standard)",
    "9:16 (Portrait Widescreen)",
    "16:9 (Widescreen)",
    "21:9 (Ultrawide)",
];

fn resolve_ratio_node_label(nodes: &serde_json::Map<String, Value>, node_id: &str, requested: &str) -> String {
    let class = nodes
        .get(node_id)
        .and_then(|node| node.get("class_type"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    if class != "resolutionselector" || requested.contains(" (") {
        return requested.to_string();
    }
    let prefix = requested.trim().split(' ').next().unwrap_or_default().to_string();
    RESOLUTION_SELECTOR_RATIOS
        .iter()
        .find(|option| option.to_lowercase().starts_with(&format!("{prefix} ")))
        .map(|option| option.to_string())
        .unwrap_or_else(|| requested.to_string())
}

/// 按工作流节点映射注入 prompt/steps/宽高/checkpoint，提交 /prompt。
fn build_prompt_payload(workflow: &Value, request: &Value) -> Result<Value, String> {
    let mut nodes = workflow
        .get("workflow")
        .and_then(Value::as_object)
        .cloned()
        .ok_or("工作流缺少节点图")?;
    let prompt = request.get("prompt").and_then(Value::as_str).unwrap_or_default();
    let set_input = |nodes: &mut serde_json::Map<String, Value>, node_id: Option<&str>, input_name: Option<&str>, value: Value| {
        let (Some(node_id), Some(input_name)) = (node_id, input_name) else {
            return;
        };
        if let Some(node) = nodes.get_mut(node_id) {
            node.get_mut("inputs")
                .and_then(|value| value.as_object_mut())
                .map(|inputs| inputs.insert(input_name.to_string(), value));
        }
    };
    set_input(&mut nodes, workflow.get("promptNodeId").and_then(Value::as_str), workflow.get("promptInputName").and_then(Value::as_str), json!(prompt));
    // Steps 钳位（对齐 Electron runComfyWorkflow：1..=200）。
    let steps_value = request.get("steps").and_then(Value::as_f64).unwrap_or(20.0);
    set_input(
        &mut nodes,
        workflow.get("stepsNodeId").and_then(Value::as_str),
        workflow.get("stepsInputName").and_then(Value::as_str),
        json!(steps_value.round().clamp(1.0, 200.0)),
    );
    // 宽高钳位（对齐 Electron：64..=8192）。节点映射优先取配置；配置缺失时
    // （尺寸字段补齐前持久化的旧工作流缓存）扫描节点图自愈，避免尺寸参数静默空转。
    if let (Some(width), Some(height)) = (
        request.get("width").and_then(Value::as_f64),
        request.get("height").and_then(Value::as_f64),
    ) {
        let size_target: Option<(String, String, String)> =
            config_node_pair(workflow, "widthNodeId", "widthInputName")
                .map(|(node_id, width_name)| (
                    node_id,
                    width_name,
                    workflow.get("heightInputName").and_then(Value::as_str).unwrap_or("height").to_string(),
                ))
                .or_else(|| find_numeric_size_node(&nodes).map(|node_id| (node_id, "width".to_string(), "height".to_string())));
        if let Some((node_id, width_name, height_name)) = size_target {
            set_input(&mut nodes, Some(node_id.as_str()), Some(width_name.as_str()), json!(width.round().clamp(64.0, 8192.0)));
            set_input(&mut nodes, Some(node_id.as_str()), Some(height_name.as_str()), json!(height.round().clamp(64.0, 8192.0)));
        }
    }
    // 比例/像素量/对齐倍数注入（渲染层 image.start 会携带这些字段）。
    // 节点映射优先取配置；配置缺失时扫描节点图找 ResolutionSelector 式比例节点自愈。
    let ratio_target: Option<(String, String, Option<String>, Option<String>)> =
        config_node_pair(workflow, "aspectRatioNodeId", "aspectRatioInputName")
            .map(|(node_id, input_name)| (
                node_id,
                input_name,
                workflow.get("megapixelsInputName").and_then(Value::as_str).map(str::to_string),
                workflow.get("multipleInputName").and_then(Value::as_str).map(str::to_string),
            ))
            .or_else(|| find_ratio_node(&nodes));
    if let Some((ratio_node_id, ratio_input_name, megapixels_input, multiple_input)) = ratio_target {
        if let Some(aspect_ratio) = request.get("aspectRatio").and_then(Value::as_str).filter(|value| !value.is_empty()) {
            let value = resolve_ratio_node_label(&nodes, &ratio_node_id, aspect_ratio);
            set_input(&mut nodes, Some(ratio_node_id.as_str()), Some(ratio_input_name.as_str()), json!(value));
        }
        if let (Some(megapixels), Some(input_name)) = (
            request.get("megapixels").and_then(Value::as_f64).filter(|value| value.is_finite()),
            megapixels_input,
        ) {
            set_input(&mut nodes, Some(ratio_node_id.as_str()), Some(input_name.as_str()), json!(megapixels.clamp(0.1, 64.0)));
        }
        if let (Some(multiple), Some(input_name)) = (
            request.get("multiple").and_then(Value::as_f64).filter(|value| value.is_finite()),
            multiple_input,
        ) {
            set_input(&mut nodes, Some(ratio_node_id.as_str()), Some(input_name.as_str()), json!(multiple.round().clamp(1.0, 1024.0)));
        }
    }
    if let Some(checkpoint) = request.get("checkpoint").and_then(Value::as_str).filter(|value| !value.is_empty()) {
        set_input(
            &mut nodes,
            workflow.get("modelNodeId").and_then(Value::as_str),
            workflow.get("modelInputName").and_then(Value::as_str),
            json!(checkpoint),
        );
    }
    // 随机种子：所有数值型 seed/noise_seed 输入写入同一随机数（对齐 Electron runComfyWorkflow）。
    let random_seed = {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as u64)
            .unwrap_or(0);
        // 混入 prompt 字节做 FNV-1a，避免连续请求撞同一个种子。
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for byte in prompt.as_bytes() {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        ((nanos ^ hash) % 2_147_483_647) as i64
    };
    for node in nodes.values_mut() {
        if let Some(inputs) = node.get_mut("inputs").and_then(|value| value.as_object_mut()) {
            for name in ["seed", "noise_seed"] {
                if inputs.get(name).and_then(|value| value.as_f64()).is_some() {
                    inputs.insert(name.to_string(), json!(random_seed));
                }
            }
        }
    }
    Ok(Value::Object(nodes))
}

async fn process_image(app: &AppHandle, state: &AppState, request: &Value) -> Result<Vec<Value>, String> {
    let request_id = request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    let stop_flag = state.stop_flag(&request_id);
    process_image_inner(app, state, request, None, &stop_flag).await
}

/// generate_image 工具的内联执行入口（对齐 Electron executeGenerateImage → runComfyWorkflow）：
/// 不走串行队列，直接跑 ComfyUI 并返回产出；进度走回调（agent 侧发 tool_progress），
/// 停止标志用 agent 请求的（用户停止任务时同步打断轮询）。
pub async fn run_inline(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    stop_flag: &Arc<AtomicBool>,
    on_progress: &(dyn Fn(&str) + Send + Sync),
) -> Result<Vec<Value>, String> {
    process_image_inner(app, state, request, Some(on_progress), stop_flag).await
}

async fn process_image_inner(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    sink: Option<&(dyn Fn(&str) + Send + Sync)>,
    stop_flag: &Arc<AtomicBool>,
) -> Result<Vec<Value>, String> {
    let request_id = request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    // 进度/状态上报：内联模式走回调（agent tool_progress），队列模式走 image:event。
    let report = |content: &str| {
        if let Some(callback) = sink {
            callback(content);
        } else {
            send(app, &request_id, json!({ "type": "status", "content": content }));
        }
    };
    let base_url = request.get("baseUrl").and_then(Value::as_str).ok_or("缺少 baseUrl")?;
    let base = base_url.trim().trim_end_matches('/');
    let workflow = request.get("workflow").cloned().unwrap_or(json!({}));
    let prompt_payload = build_prompt_payload(&workflow, request)?;

    report("正在提交 ComfyUI 任务");
    // no_proxy：ComfyUI 是本地服务，不走环境变量代理（对齐 Electron fetch）。
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .no_proxy()
        .build()
        .map_err(|error| error.to_string())?;

    // 提交 /prompt（client_id 对齐 Electron runComfyWorkflow）。
    let client_id = format!("lyra-{}", now_ms());
    let response = client
        .post(format!("{base}/prompt"))
        .json(&json!({ "prompt": prompt_payload, "client_id": client_id }))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        // 拒绝详情（对齐 Electron）：node_errors JSON 优先（2000 字），否则 HTTP 状态。
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| value.get("node_errors").cloned())
            .map(|errors| serde_json::to_string(&errors).unwrap_or_default().chars().take(2000).collect::<String>())
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(format!("ComfyUI 拒绝了工作流：{detail}"));
    }
    let prompt_id = response
        .json::<Value>()
        .await
        .map_err(|error| error.to_string())?
        .get("prompt_id")
        .and_then(Value::as_str)
        .ok_or("ComfyUI 未返回 prompt_id")?
        .to_string();

    // 轮询 /history/{prompt_id}。
    report("图片生成中");
    let mut progress: u64 = 0;
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        if stop_flag.load(Ordering::SeqCst) {
            let _ = client.post(format!("{base}/interrupt")).send().await;
            return Err("图片任务已停止".to_string());
        }
        let history: Value = client
            .get(format!("{base}/history/{prompt_id}"))
            .send()
            .await
            .map_err(|error| error.to_string())?
            .json()
            .await
            .unwrap_or(json!({}));
        let Some(entry) = history.get(&prompt_id).filter(|value| value.is_object()) else {
            progress += 1;
            if let Some(callback) = sink {
                callback(&format!("图片生成中 {:.0}%", (progress % 30) as f64 / 30.0 * 100.0));
            } else {
                send(app, &request_id, json!({ "type": "progress", "progress": (progress % 30) as f64 / 30.0 }));
            }
            continue;
        };
        // 完成：收集输出图片（对齐 Electron outputImages + runComfyWorkflow 落盘段）。
        let outputs = entry.get("outputs").and_then(Value::as_object).cloned().unwrap_or_default();
        let mut images: Vec<Value> = Vec::new();
        for output in outputs.values() {
            let files = output.get("images").and_then(Value::as_array).cloned().unwrap_or_default();
            for file in files {
                let filename = file.get("filename").and_then(Value::as_str).unwrap_or_default();
                let subfolder = file.get("subfolder").and_then(Value::as_str).unwrap_or("");
                let file_type = file.get("type").and_then(Value::as_str).unwrap_or("output");
                if filename.is_empty() {
                    continue;
                }
                let response = client
                    .get(format!("{base}/view"))
                    .query(&[("filename", filename), ("subfolder", subfolder), ("type", file_type)])
                    .send()
                    .await;
                // 单张读取失败跳过不拖垮整批（对齐 Electron continue）。
                let Ok(response) = response else { continue };
                if !response.status().is_success() {
                    continue;
                }
                let content_type = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_string);
                let bytes = response.bytes().await.map_err(|error| error.to_string())?;
                let (target, mime_type) = save_generated_image(state, filename, content_type.as_deref(), &bytes)?;
                let local_url = local_file_url(&target);
                let saved_name = target
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_else(|| filename.to_string());
                images.push(json!({
                    "name": saved_name,
                    "kind": "image",
                    "mimeType": mime_type,
                    "size": bytes.len(),
                    "data": local_url,
                    "thumbnail": local_url
                }));
            }
        }
        if images.is_empty() {
            return Err("ComfyUI 任务完成但没有产出图片".to_string());
        }
        return Ok(images);
    }
}

/// 落盘产出图片（对齐 Electron runComfyWorkflow 落盘段）：
/// `{时间戳}-{uuid}-{清洗后原名}{原扩展名}`，MIME 优先取响应 content-type。
fn save_generated_image(
    state: &AppState,
    reference_filename: &str,
    content_type: Option<&str>,
    bytes: &[u8],
) -> Result<(PathBuf, String), String> {
    std::fs::create_dir_all(&state.generated_images_dir).map_err(|error| error.to_string())?;
    let extension = std::path::Path::new(reference_filename)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .filter(|value| value.len() > 1)
        .unwrap_or_else(|| ".png".to_string());
    let base = std::path::Path::new(reference_filename)
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let clean_base = sanitize_base_name(&base);
    // 落盘名带时间戳+uuid 前缀避免重名覆盖；name 字段与预览/右键均指向该真实文件。
    let target = state.generated_images_dir.join(format!(
        "{}-{}-{}{}",
        now_ms(),
        uuid::Uuid::new_v4(),
        clean_base,
        extension
    ));
    std::fs::write(&target, bytes).map_err(|error| error.to_string())?;
    let mime_type = content_type
        .map(str::to_string)
        .unwrap_or_else(|| image_mime_type(reference_filename).to_string());
    Ok((target, mime_type))
}

/// 文件名清洗（对齐 Electron `[\p{L}\p{N}._-]+` 之外的字符 → `_`）。
fn sanitize_base_name(value: &str) -> String {
    let mut result = String::new();
    let mut pending_underscore = false;
    for ch in value.chars() {
        if ch.is_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            if pending_underscore && !result.is_empty() {
                result.push('_');
            }
            pending_underscore = false;
            result.push(ch);
        } else {
            pending_underscore = true;
        }
    }
    if result.is_empty() {
        "generated".to_string()
    } else {
        result
    }
}

/// 扩展名兜底 MIME（对齐 Electron imageMimeType）。
fn image_mime_type(filename: &str) -> &'static str {
    let lower = filename.to_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        "image/png"
    }
}

/// 渲染层 localImageSource 同款 URL：local-file:///C:/...（正斜杠）。
pub fn local_file_url(path: &Path) -> String {
    format!("local-file:///{}", path.to_string_lossy().replace('\\', "/"))
}

#[tauri::command]
pub async fn image_start(app: AppHandle, state: State<'_, AppState>, request: Value) -> Result<bool, String> {
    let prompt = request.get("prompt").and_then(Value::as_str).unwrap_or("").trim();
    if prompt.is_empty() {
        return Err("图片描述不能为空".to_string());
    }
    if request.get("workflow").and_then(|value| value.get("id")).is_none() {
        return Err("请先选择 ComfyUI 工作流".to_string());
    }
    let stop_flag = state.stop_flag(
        request.get("requestId").and_then(Value::as_str).unwrap_or_default(),
    );
    stop_flag.store(false, Ordering::SeqCst);
    enqueue(app, &state, request).await.map(|_| true)
}

#[tauri::command]
pub async fn image_stop(state: State<'_, AppState>, request_id: String, base_url: String) -> Result<bool, String> {
    // 队列中：直接移除；否则置停止标志并打断 ComfyUI。
    let removed = {
        let mut queue = image_queue().lock().unwrap();
        if let Some(position) = queue.iter().position(|item| item.get("requestId").and_then(Value::as_str) == Some(request_id.as_str())) {
            queue.remove(position);
            true
        } else {
            false
        }
    };
    if removed {
        return Ok(true);
    }
    if state
        .active_image_request
        .lock()
        .unwrap()
        .as_deref()
        .map(|value| value == request_id)
        .unwrap_or(false)
    {
        let flag = state.stop_flag(&request_id);
        flag.store(true, Ordering::SeqCst);
        // 主动打断 ComfyUI 当前任务。
        let base = base_url.trim().trim_end_matches('/');
        if !base.is_empty() {
            let _ = reqwest::Client::builder()
                .no_proxy()
                .build()
                .unwrap_or_default()
                .post(format!("{base}/interrupt"))
                .send()
                .await;
        }
        return Ok(true);
    }
    Ok(false)
}

/// 供 chat/agent 的 generate_image 工具复用：产出目录。
#[allow(dead_code)]
pub fn generated_images_dir(state: &AppState) -> PathBuf {
    state.generated_images_dir.clone()
}

/// 时间戳（保留给未来 usage 统计）。
#[allow(dead_code)]
fn timestamp() -> u128 {
    now_ms()
}