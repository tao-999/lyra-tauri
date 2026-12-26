// 全局共享状态：应用数据目录、运行中的请求控制器、MCP 管理器句柄等。
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::AppHandle;

/// 运行中 agent 的可重连会话：事件环形缓冲，供渲染层重载后回放接回。
#[derive(Clone)]
pub struct LiveAgentSession {
    pub request_id: String,
    pub conversation_id: String,
    pub assistant_message_id: String,
    pub model_label: String,
    pub provider: String,
    pub buffer: VecDeque<serde_json::Value>,
    pub paused: bool,
    pub finished_at: Option<u128>,
}

pub const AGENT_EVENT_BUFFER_LIMIT: usize = 500;

#[derive(Default, Clone)]
pub struct AppState {
    /// userData/state：持久化状态与会话分片目录（与 Electron 版同构）。
    pub state_dir: PathBuf,
    /// userData/state/conversations
    pub conversations_dir: PathBuf,
    /// userData/generated-images：generate_image 产出目录。
    pub generated_images_dir: PathBuf,
    /// userData/mcp-servers.json
    pub mcp_config_path: PathBuf,
    /// 单实例插件转交的待打开路径（app:takeOpenPaths 取走即清空）。
    pub pending_open_paths: Arc<Mutex<Vec<String>>>,
    /// chat/agent/image 请求的中止标志。
    pub stop_flags: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// 重复打断闩锁：interrupt-repetition 置位，流式循环消费。
    pub repetition_interrupts: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// 引导打断闩锁：agent:guide 置位，流式循环在每次迭代顶部消费——
    /// 用户运行中补充消息到达时立即打断当前生成，注入补充后原地重发。
    pub guidance_interrupts: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// 手动压缩闩锁：环上压缩按钮置位，流式循环顶部消费——空闲时直接压缩，
    /// 生成中打断当前生成、压缩后原地重发（复用 85% 压缩机制）。
    pub manual_compacts: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// agent 引导队列（agent:guide 注入，循环在轮次间消费）。
    pub guidance_queues: Arc<Mutex<HashMap<String, Arc<Mutex<Vec<serde_json::Value>>>>>>,
    /// agent 审批等待：approvalId → oneshot 发送端。
    pub approval_senders: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>>,
    /// 运行中 agent 的会话缓冲。
    pub live_sessions: Arc<Mutex<HashMap<String, LiveAgentSession>>>,
    /// 命令进程表：id → 子进程句柄。
    pub commands: Arc<Mutex<HashMap<String, Arc<Mutex<Option<tokio::process::Child>>>>>>,
    /// MCP 管理器。
    pub mcp: Arc<Mutex<Option<Arc<crate::mcp::McpManager>>>>,
    /// ComfyUI 当前活动图片请求（comfy:free 需要它判断忙闲）。
    pub active_image_request: Arc<Mutex<Option<String>>>,
}

impl AppState {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let state_dir = app_data_dir.join("state");
        Self {
            state_dir: state_dir.clone(),
            conversations_dir: state_dir.join("conversations"),
            generated_images_dir: app_data_dir.join("generated-images"),
            mcp_config_path: app_data_dir.join("mcp-servers.json"),
            pending_open_paths: Arc::new(Mutex::new(Vec::new())),
            stop_flags: Arc::new(Mutex::new(HashMap::new())),
            repetition_interrupts: Arc::new(Mutex::new(HashMap::new())),
            guidance_interrupts: Arc::new(Mutex::new(HashMap::new())),
            manual_compacts: Arc::new(Mutex::new(HashMap::new())),
            guidance_queues: Arc::new(Mutex::new(HashMap::new())),
            approval_senders: Arc::new(Mutex::new(HashMap::new())),
            live_sessions: Arc::new(Mutex::new(HashMap::new())),
            commands: Arc::new(Mutex::new(HashMap::new())),
            mcp: Arc::new(Mutex::new(None)),
            active_image_request: Arc::new(Mutex::new(None)),
        }
    }

    pub fn stop_flag(&self, request_id: &str) -> Arc<AtomicBool> {
        let mut flags = self.stop_flags.lock().unwrap();
        flags
            .entry(request_id.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }

    pub fn repetition_flag(&self, request_id: &str) -> Arc<AtomicBool> {
        let mut flags = self.repetition_interrupts.lock().unwrap();
        flags
            .entry(request_id.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }

    pub fn guidance_flag(&self, request_id: &str) -> Arc<AtomicBool> {
        let mut flags = self.guidance_interrupts.lock().unwrap();
        flags
            .entry(request_id.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }

    pub fn manual_compact_flag(&self, request_id: &str) -> Arc<AtomicBool> {
        let mut flags = self.manual_compacts.lock().unwrap();
        flags
            .entry(request_id.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }

    pub fn take_manual_compact(&self, request_id: &str) -> bool {
        self.manual_compacts
            .lock()
            .unwrap()
            .remove(request_id)
            .map(|flag| flag.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    pub fn take_repetition(&self, request_id: &str) -> bool {
        self.repetition_interrupts
            .lock()
            .unwrap()
            .remove(request_id)
            .map(|flag| flag.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    pub fn clear_stop_flag(&self, request_id: &str) {
        self.stop_flags.lock().unwrap().remove(request_id);
        self.repetition_interrupts.lock().unwrap().remove(request_id);
        self.guidance_interrupts.lock().unwrap().remove(request_id);
        self.manual_compacts.lock().unwrap().remove(request_id);
    }

    /// 向运行中 agent 的会话缓冲追加事件（环形，超限丢最旧）。
    pub fn push_agent_event(&self, request_id: &str, event: serde_json::Value) {
        let is_terminal = event.get("type").and_then(|value| value.as_str()) == Some("done")
            || event.get("type").and_then(|value| value.as_str()) == Some("error");
        let mut sessions = self.live_sessions.lock().unwrap();
        if let Some(session) = sessions.get_mut(request_id) {
            if session.buffer.len() >= AGENT_EVENT_BUFFER_LIMIT {
                session.buffer.pop_front();
            }
            session.buffer.push_back(event);
            if is_terminal {
                session.finished_at = Some(now_ms());
            }
        }
    }
}

pub fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0)
}

/// 与 Electron 版 safeSegment 等价：encodeURIComponent 后把 % 换成 _。
pub fn safe_segment(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'!' | b'*'
            | b'(' | b')' => out.push(*byte as char),
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out.replace('%', "_")
}

/// 向窗口广播事件；窗口不存在时静默丢弃。
pub fn emit_event(app: &AppHandle, channel: &str, payload: serde_json::Value) {
    use tauri::Emitter;
    let _ = app.emit_to("main", channel, payload);
}