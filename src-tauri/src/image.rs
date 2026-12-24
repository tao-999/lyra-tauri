// 图片生成 IPC：串行队列 + ComfyUI /prompt 提交、/history 轮询、产出落盘。
// 事件通道 image:event，类型 status/reasoning/chunk/prompt/progress/done/error。
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::state::{emit_event, now_ms, safe_segment, AppState};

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
/// 按工作流节点映射注入 prompt/steps/宽高/checkpoint，提交 /prompt。
fn build_prompt_payload(workflow: &Value, request: &Value) -> Result<Value, String> {
    let mut nodes = workflow
        .get("workflow")
        .and_then(Value::as_object)
        .cloned()
        .ok_or("工作流缺少节点图")?;
    let prompt = request.get("prompt").and_then(Value::as_str).unwrap_or_default();
    let set_input = |nodes: &mut serde_json::Map<String, Value>, node_id: Option<&Value>, input_name: Option<&Value>, value: Value| {
        let (Some(node_id), Some(input_name)) = (node_id.and_then(Value::as_str), input_name.and_then(Value::as_str)) else {
            return;
        };
        if let Some(node) = nodes.get_mut(node_id) {
            node.get_mut("inputs")
                .and_then(|value| value.as_object_mut())
                .map(|inputs| inputs.insert(input_name.to_string(), value));
        }
    };
    set_input(&mut nodes, workflow.get("promptNodeId"), workflow.get("promptInputName"), json!(prompt));
    // Steps 钳位（对齐 Electron runComfyWorkflow：1..=200）。
    let steps_value = request.get("steps").and_then(Value::as_f64).unwrap_or(20.0);
    set_input(
        &mut nodes,
        workflow.get("stepsNodeId"),
        workflow.get("stepsInputName"),
        json!(steps_value.round().clamp(1.0, 200.0)),
    );
    // 宽高钳位（对齐 Electron：64..=8192）。
    if let (Some(width), Some(height)) = (
        request.get("width").and_then(Value::as_f64),
        request.get("height").and_then(Value::as_f64),
    ) {
        set_input(
            &mut nodes,
            workflow.get("widthNodeId"),
            workflow.get("widthInputName"),
            json!(width.round().clamp(64.0, 8192.0)),
        );
        set_input(
            &mut nodes,
            workflow.get("heightNodeId"),
            workflow.get("heightInputName"),
            json!(height.round().clamp(64.0, 8192.0)),
        );
    }
    // 比例/像素量/对齐倍数注入（渲染层 image.start 会携带这些字段）。
    if let Some(aspect_ratio) = request.get("aspectRatio").and_then(Value::as_str).filter(|value| !value.is_empty()) {
        set_input(
            &mut nodes,
            workflow.get("aspectRatioNodeId"),
            workflow.get("aspectRatioInputName"),
            json!(aspect_ratio),
        );
    }
    if let Some(megapixels) = request.get("megapixels").and_then(Value::as_f64).filter(|value| value.is_finite()) {
        set_input(
            &mut nodes,
            workflow.get("megapixelsNodeId"),
            workflow.get("megapixelsInputName"),
            json!(megapixels.clamp(0.1, 64.0)),
        );
    }
    if let Some(multiple) = request.get("multiple").and_then(Value::as_f64).filter(|value| value.is_finite()) {
        set_input(
            &mut nodes,
            workflow.get("multipleNodeId"),
            workflow.get("multipleInputName"),
            json!(multiple.round().clamp(1.0, 1024.0)),
        );
    }
    if let Some(checkpoint) = request.get("checkpoint").and_then(Value::as_str).filter(|value| !value.is_empty()) {
        set_input(
            &mut nodes,
            workflow.get("modelNodeId"),
            workflow.get("modelInputName"),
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
    let base_url = request.get("baseUrl").and_then(Value::as_str).ok_or("缺少 baseUrl")?;
    let base = base_url.trim().trim_end_matches('/');
    let workflow = request.get("workflow").cloned().unwrap_or(json!({}));
    let prompt_payload = build_prompt_payload(&workflow, request)?;

    send(app, &request_id, json!({ "type": "status", "content": "正在提交 ComfyUI 任务" }));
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
        let text = response.text().await.unwrap_or_default();
        return Err(format!("ComfyUI 提交失败：{}", text.chars().take(300).collect::<String>()));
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
    send(app, &request_id, json!({ "type": "status", "content": "图片生成中" }));
    let stop_flag = state.stop_flag(&request_id);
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
            send(app, &request_id, json!({ "type": "progress", "progress": (progress % 30) as f64 / 30.0 }));
            continue;
        };
        // 完成：收集输出图片。
        let outputs = entry.get("outputs").and_then(Value::as_object).cloned().unwrap_or_default();
        let mut images: Vec<Value> = Vec::new();
        for (index, output) in outputs.values().enumerate() {
            let files = output.get("images").and_then(Value::as_array).cloned().unwrap_or_default();
            for file in files {
                let filename = file.get("filename").and_then(Value::as_str).unwrap_or_default();
                let subfolder = file.get("subfolder").and_then(Value::as_str).unwrap_or("");
                let file_type = file.get("type").and_then(Value::as_str).unwrap_or("output");
                if filename.is_empty() {
                    continue;
                }
                let bytes = client
                    .get(format!("{base}/view"))
                    .query(&[("filename", filename), ("subfolder", subfolder), ("type", file_type)])
                    .send()
                    .await
                    .map_err(|error| error.to_string())?
                    .bytes()
                    .await
                    .map_err(|error| error.to_string())?;
                let target = save_generated_image(state, &request_id, index, &bytes)?;
                images.push(json!({
                    "name": format!("{}-{}.png", safe_segment(&request_id), index + 1),
                    "kind": "image",
                    "mimeType": "image/png",
                    "size": bytes.len(),
                    "data": local_file_url(&target)
                }));
            }
        }
        if images.is_empty() {
            return Err("ComfyUI 任务完成但没有产出图片".to_string());
        }
        return Ok(images);
    }
}

fn save_generated_image(state: &AppState, request_id: &str, index: usize, bytes: &[u8]) -> Result<PathBuf, String> {
    std::fs::create_dir_all(&state.generated_images_dir).map_err(|error| error.to_string())?;
    let target = state
        .generated_images_dir
        .join(format!("{}-{}.png", safe_segment(request_id), index + 1));
    std::fs::write(&target, bytes).map_err(|error| error.to_string())?;
    Ok(target)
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