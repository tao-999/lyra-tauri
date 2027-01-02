// OpenAI 兼容 /v1/chat/completions SSE 流式客户端：chat、agent、image 三个模块共用。
// 对齐 Electron 版 models.ts 的 streamChat：delta.content → chunk，
// delta.reasoning_content/reasoning/thinking → reasoning，tool_calls 按 index 聚合，
// stream_options.include_usage 收尾时给出 usage。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Map, Value};

/// 一次流式补全的结果：正文、思考、聚合后的工具调用与用量。
pub struct StreamResult {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<Value>,
    pub usage: Option<Value>,
    /// 工具调用 arguments JSON 解析失败时的错误描述（对齐 Electron toolCallParseError）：
    /// chat/agent 循环据此挂「运行时纠正」消息。
    pub parse_error: Option<String>,
    /// 流式期间服务端实测占用（live prompt+generated）达到压缩阈值（≥85%）：
    /// 生成已被就地打断，agent 循环必须先执行压缩再原地重发本轮。
    pub compaction_required: bool,
    /// 流式期间服务端实测占用（live prompt+generated）超出活窗口 100%：
    /// 生成已被就地打断，agent 循环必须先截断（丢弃旧消息）再原地重发本轮。
    pub truncation_required: bool,
    /// 流式期间用户补充消息（agent:guide）到达：生成已被就地打断，
    /// agent 循环应注入补充并原地重发本轮。
    pub guidance_interrupted: bool,
}

fn text_field(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string).filter(|text| !text.is_empty())
}

/// 按字符估算 Token 量（对齐 Electron 版 estimateTextTokens）：ASCII ÷4 + 非 ASCII ×1，向上取整。
pub fn estimate_text_tokens(value: &str) -> u64 {
    // 校准至本服务端（Basalt/Qwen tokenizer）实测比率（2026-12-25 探针）：
    //   中文 16000 字符 → 11999 tokens = 0.75 tok/字符（旧系数按 1.0 计，高估 33%）；
    //   英文 27250 字符 → 5999 tokens = 0.22 tok/字符（1/4=0.25，略保守可接受）。
    // 高估的实害：①计数条/上下文环 prefill 第一帧虚高（随后被服务端实测替换而回落，
    // 看起来像"环涨上去又掉下来"）；②请求前瘦身阈值按估算判 85%，中文内容在真实
    // 占用仅 ~65% 时就误触发归档。
    let mut ascii = 0u64;
    let mut other = 0u64;
    for character in value.chars() {
        if (character as u32) <= 127 {
            ascii += 1;
        } else {
            other += 1;
        }
    }
    ((ascii as f64 / 4.0) + other as f64 * 0.75).ceil() as u64
}

fn max_defined(left: Option<f64>, right: Option<f64>) -> Option<f64> {
    match (left, right) {
        (None, None) => None,
        (Some(value), None) | (None, Some(value)) => Some(value.max(0.0)),
        (Some(left), Some(right)) => Some(left.max(right).max(0.0)),
    }
}

/// 合并两次 SSE usage 载荷（对齐 model-usage.ts mergeOpenAiUsagePayload）：逐字段取最大值。
fn merge_usage_payload(previous: Option<&Value>, incoming: &Value) -> Value {
    let mut result = previous.cloned().unwrap_or_else(|| json!({}));
    let Some(object) = result.as_object_mut() else { return result };
    for key in [
        "prompt_tokens",
        "completion_tokens",
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "cached_tokens",
        "prompt_cache_hit_tokens",
        "cache_read_input_tokens",
    ] {
        let merged = max_defined(
            previous.and_then(|value| value.get(key)).and_then(Value::as_f64),
            incoming.get(key).and_then(Value::as_f64),
        );
        if let Some(value) = merged {
            object.insert(key.into(), json!(value));
        }
    }
    for key in ["prompt_tokens_details", "input_tokens_details"] {
        let merged = max_defined(
            previous.and_then(|value| value.get(key)).and_then(|nested| nested.get("cached_tokens")).and_then(Value::as_f64),
            incoming.get(key).and_then(|nested| nested.get("cached_tokens")).and_then(Value::as_f64),
        );
        if let Some(value) = merged {
            object.insert(key.into(), json!({ "cached_tokens": value }));
        }
    }
    result
}

/// 合并两次 SSE timings 载荷（对齐 mergeOpenAiTimingsPayload）：计数取最大，速度取最近一次。
fn merge_timings_payload(previous: Option<&Value>, incoming: &Value) -> Value {
    let mut result = previous.cloned().unwrap_or_else(|| json!({}));
    let Some(object) = result.as_object_mut() else { return result };
    for key in ["cache_n", "prompt_n", "prompt_ms", "predicted_n", "predicted_ms"] {
        let merged = max_defined(
            previous.and_then(|value| value.get(key)).and_then(Value::as_f64),
            incoming.get(key).and_then(Value::as_f64),
        );
        if let Some(value) = merged {
            object.insert(key.into(), json!(value));
        }
    }
    for key in ["predicted_per_second", "prompt_per_second"] {
        if incoming.get(key).and_then(Value::as_f64).is_some() {
            object.insert(key.into(), incoming[key].clone());
        } else if let Some(value) = previous.and_then(|value| value.get(key)) {
            object.insert(key.into(), value.clone());
        }
    }
    result
}

/// 跨请求会话级前缀缓存基线：同一会话上一轮流尾实测的 (prompt, cached)，落盘
/// 到 state/ledgers/cache.json。新会话首轮流尾实测到达前没有本轮服务端数据，
/// 流式期间用上一轮基线驱动计数条（输入/缓存命中），保证显示的是服务端实测口径
/// 而不是本地估算。
/// 服务端 live 状态快照（轮询 {base_url}/metrics 的 live 对象）。prefill 阶段
/// prompt_tokens 即服务端精确值；generated/tok_s 实时解码进度。流式限频块据此
/// 上报计数条（对齐 Basalt web topbar 的实时数据）。
#[derive(Default)]
pub struct LiveSlot {
    pub state: String,
    pub prompt_tokens: u64,
    pub generated: u64,
    pub tok_s: f64,
    pub prefill_tok_s: f64,
    /// /slots 的 prefill_done：prefill 阶段已读 token 数（进度 = prefill_done / prompt_tokens）。
    pub prefill_done: u64,
    /// /slots 的 reused：前缀命中 token 数（实时缓存命中）。
    pub reused: u64,
    /// /metrics.live 的 phase：reading the prompt / thinking / …（区分 prefill 与生成）。
    pub phase: String,
}

#[derive(Default)]
pub struct ServerCacheBaseline {
    prompt: u64,
    cached: u64,
    /// 上一轮服务端 reused（前缀命中数）：本轮 prefill 阶段的缓存命中用它
    /// （前缀逐字节延续，上一轮 reused 就是本轮 prefill 完成的命中数）。
    reused: u64,
    /// 基线所属会话（避免串会话）。
    conversation: String,
}

static SERVER_CACHE_BASELINE: OnceLock<Mutex<Option<ServerCacheBaseline>>> = OnceLock::new();

fn server_cache_baseline() -> &'static Mutex<Option<ServerCacheBaseline>> {
    SERVER_CACHE_BASELINE.get_or_init(|| Mutex::new(None))
}

fn server_cache_baseline_path() -> Option<std::path::PathBuf> {
    LEDGER_DIR.get().map(|dir| dir.join("cache.json"))
}

/// 加载基线（内存优先，回退磁盘）；会话不匹配时返回 None（首轮无基线可用）。
pub fn server_cache_baseline_for(conversation_id: &str) -> Option<(u64, u64, u64)> {
    {
        let guard = server_cache_baseline().lock().unwrap();
        if let Some(baseline) = guard.as_ref() {
            if baseline.conversation == conversation_id {
                return Some((baseline.prompt, baseline.cached, baseline.reused));
            }
        }
    }
    let text = std::fs::read_to_string(server_cache_baseline_path()?).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    if value.get("conversation").and_then(Value::as_str) != Some(conversation_id) {
        return None;
    }
    let prompt = value.get("promptTokens").and_then(Value::as_u64)?;
    let cached = value.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
    let reused = value.get("reused").and_then(Value::as_u64).unwrap_or(0);
    let mut guard = server_cache_baseline().lock().unwrap();
    *guard = Some(ServerCacheBaseline { prompt, cached, reused, conversation: conversation_id.to_string() });
    Some((prompt, cached, reused))
}

/// 流尾实测 usage 到达时刷新基线（内存 + 磁盘）。只接受非估算、prompt>0 的实测值。
pub fn note_server_cache_baseline(conversation_id: &str, usage: &Value, reused: u64) {
    if usage.get("estimated").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    let prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
    if prompt == 0 {
        return;
    }
    let cached = usage.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
    {
        let mut guard = server_cache_baseline().lock().unwrap();
        *guard = Some(ServerCacheBaseline {
            prompt,
            cached,
            reused,
            conversation: conversation_id.to_string(),
        });
    }
    let Some(path) = server_cache_baseline_path() else { return };
    let payload = json!({
        "conversation": conversation_id,
        "promptTokens": prompt,
        "cachedPromptTokens": cached,
        "reused": reused,
    });
    if let Ok(text) = serde_json::to_string(&payload) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, &text).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

/// 把 OpenAI usage/timings 载荷转成 TokenUsage（对齐 tokenUsageFromOpenAiPayload + model-usage.ts）。
pub fn token_usage_from_payload(usage: &Value, timings: Option<&Value>) -> Value {
    let cached_prompt_tokens = [
        usage.pointer("/prompt_tokens_details/cached_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        usage.pointer("/input_tokens_details/cached_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        usage.get("prompt_cache_hit_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        usage.get("cache_read_input_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        usage.get("cached_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        timings.and_then(|value| value.get("cache_n")).and_then(Value::as_f64).unwrap_or(0.0),
    ]
    .into_iter()
    .fold(0.0f64, f64::max)
    .max(0.0);

    // 缓存字段是否被服务端显式上报（哪怕报 0）：区分「真·未命中」与「该帧没带
    // 缓存字段」。流尾 timings 帧常缺 cache_n，不能把缺字段当 0 累加。
    let cached_reported = usage
        .pointer("/prompt_tokens_details/cached_tokens").and_then(Value::as_f64).is_some()
        || usage
            .pointer("/input_tokens_details/cached_tokens").and_then(Value::as_f64).is_some()
        || usage.get("prompt_cache_hit_tokens").and_then(Value::as_f64).is_some()
        || usage.get("cache_read_input_tokens").and_then(Value::as_f64).is_some()
        || usage.get("cached_tokens").and_then(Value::as_f64).is_some()
        || timings.and_then(|value| value.get("cache_n")).and_then(Value::as_f64).is_some();

    let prompt_tokens = [
        usage.get("prompt_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        usage.get("input_tokens").and_then(Value::as_f64).unwrap_or(0.0),
        (timings.and_then(|value| value.get("prompt_n")).and_then(Value::as_f64).unwrap_or(0.0) + cached_prompt_tokens).max(0.0),
    ]
    .into_iter()
    .fold(0.0f64, f64::max);

    let completion_tokens = usage
        .get("completion_tokens")
        .and_then(Value::as_f64)
        .or_else(|| usage.get("output_tokens").and_then(Value::as_f64))
        .or_else(|| timings.and_then(|value| value.get("predicted_n")).and_then(Value::as_f64))
        .unwrap_or(0.0);

    // 等效解码时长：优先 timings.predicted_ms；缺失时用 predicted_per_second 反推。
    let mut generation_duration_ms = timings
        .and_then(|value| value.get("predicted_ms"))
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0);
    if generation_duration_ms.is_none() && completion_tokens > 0.0 {
        if let Some(speed) = timings
            .and_then(|value| value.get("predicted_per_second"))
            .and_then(Value::as_f64)
            .filter(|value| *value > 0.0)
        {
            generation_duration_ms = Some(completion_tokens / speed * 1000.0);
        }
    }

    let prompt_rounded = prompt_tokens.max(0.0).round() as u64;
    let completion_rounded = completion_tokens.max(0.0).round() as u64;
    let mut result = json!({
        "promptTokens": prompt_rounded,
        "completionTokens": completion_rounded,
        "totalTokens": prompt_rounded + completion_rounded,
        "estimated": false
    });
    if cached_prompt_tokens > 0.0 || cached_reported {
        result["cachedPromptTokens"] = json!((cached_prompt_tokens.round() as u64).min(prompt_rounded));
    }
    // 纯解码速度：引擎实测 predicted_per_second 优先；否则由等效时长推导。
    let decode_speed = timings
        .and_then(|value| value.get("predicted_per_second"))
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0);
    if let Some(speed) = decode_speed {
        result["tokensPerSecond"] = json!(speed);
        if completion_rounded > 0 {
            result["generationDurationMs"] = json!(completion_rounded as f64 / speed * 1000.0);
        }
    } else if let Some(duration) = generation_duration_ms.filter(|value| *value > 0.0) {
        result["generationDurationMs"] = json!(duration);
        if completion_rounded > 0 {
            result["tokensPerSecond"] = json!(completion_rounded as f64 / (duration / 1000.0));
        }
    }
    // 预填充速度：timings.prompt_per_second 优先；缺失时用 prompt_n/prompt_ms 反推。
    let prefill_speed = timings
        .and_then(|value| value.get("prompt_per_second"))
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
        .or_else(|| {
            let prompt_n = timings.and_then(|value| value.get("prompt_n")).and_then(Value::as_f64).unwrap_or(0.0);
            let prompt_ms = timings.and_then(|value| value.get("prompt_ms")).and_then(Value::as_f64).unwrap_or(0.0);
            if prompt_n > 0.0 && prompt_ms > 0.0 {
                Some(prompt_n / (prompt_ms / 1000.0))
            } else {
                None
            }
        });
    if let Some(speed) = prefill_speed {
        result["prefillTokensPerSecond"] = json!(speed);
    }
    result
}

/// 两次实测 usage 之间的逐字段增量（clamp ≥0，对齐 usageDelta）：流式期间实时增量记账用。
pub fn usage_delta(next: &Value, prev: &Value) -> Value {
    let field = |key: &str| {
        next.get(key).and_then(Value::as_u64).unwrap_or(0)
            .saturating_sub(prev.get(key).and_then(Value::as_u64).unwrap_or(0))
    };
    let duration = (next.get("generationDurationMs").and_then(Value::as_f64).unwrap_or(0.0)
        - prev.get("generationDurationMs").and_then(Value::as_f64).unwrap_or(0.0))
        .max(0.0);
    let mut result = json!({
        "promptTokens": field("promptTokens"),
        "completionTokens": field("completionTokens"),
        "totalTokens": field("promptTokens") + field("completionTokens"),
        "cachedPromptTokens": field("cachedPromptTokens"),
        "estimated": false
    });
    if duration > 0.0 {
        result["generationDurationMs"] = json!(duration);
    }
    // 预填充速度不是增量：取最近一次实测值（>0），否则保留先前值。
    let prefill = next
        .get("prefillTokensPerSecond")
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
        .or_else(|| prev.get("prefillTokensPerSecond").and_then(Value::as_f64).filter(|value| *value > 0.0));
    if let Some(speed) = prefill {
        result["prefillTokensPerSecond"] = json!(speed);
    }
    result
}

/// 会话级 usage 账本（对齐 recordWebUsage/visibleWebUsage/applyAverageSpeed）：
/// 每轮实测 usage 逐轮入账；可见值按 Token 加权平均解码速度（总输出 ÷ 总解码时长）。
#[derive(Default)]
pub struct UsageLedger {
    total_prompt: u64,
    total_completion: u64,
    total_cached: u64,
    total_duration_ms: f64,
    prefill: Option<f64>,
    rounds: Vec<(u64, f64)>,
    confirmed: bool,
}

impl UsageLedger {
    /// 入账一轮实测 usage（estimated=false）。
    pub fn record(&mut self, usage: &Value) {
        let prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let completion = usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        let cached = usage.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
        let duration = usage.get("generationDurationMs").and_then(Value::as_f64).unwrap_or(0.0);
        self.total_prompt += prompt;
        self.total_completion += completion;
        self.total_cached += cached;
        self.total_duration_ms += duration;
        if let Some(speed) = usage.get("prefillTokensPerSecond").and_then(Value::as_f64).filter(|value| *value > 0.0) {
            self.prefill = Some(speed);
        }
        self.rounds.push((completion, duration));
        self.confirmed = true;
    }

    /// 可见 usage（对齐 visibleWebUsage + applyAverageSpeed）：无实测值时返回估算零值。
    pub fn visible(&self) -> Value {
        if !self.confirmed {
            return json!({ "promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "estimated": true });
        }
        let mut weighted_tokens = 0u64;
        let mut weighted_ms = 0f64;
        for (completion, duration) in &self.rounds {
            if *duration > 0.0 && *completion >= 2 {
                weighted_tokens += completion;
                weighted_ms += duration;
            }
        }
        let mut result = json!({
            "promptTokens": self.total_prompt,
            "completionTokens": self.total_completion,
            "totalTokens": self.total_prompt + self.total_completion,
            "estimated": false
        });
        if self.total_cached > 0 {
            result["cachedPromptTokens"] = json!(self.total_cached.min(self.total_prompt));
        }
        if weighted_tokens > 0 && self.total_completion > 0 && weighted_ms > 0.0 {
            let average = weighted_tokens as f64 / (weighted_ms / 1000.0);
            result["tokensPerSecond"] = json!(average);
            result["generationDurationMs"] = json!(self.total_completion as f64 * 1000.0 / average);
        } else if self.total_duration_ms > 0.0 && self.total_completion > 0 {
            // 兑底：addUsage 保留的总时长推导等效速度。
            result["generationDurationMs"] = json!(self.total_duration_ms);
            result["tokensPerSecond"] = json!(self.total_completion as f64 / (self.total_duration_ms / 1000.0));
        }
        if let Some(speed) = self.prefill {
            result["prefillTokensPerSecond"] = json!(speed);
        }
        result
    }
}

/// 上下文整理触发阈值（对齐 CONTEXT_COMPACTION_TRIGGER_RATIO）。
const CONTEXT_COMPACTION_TRIGGER_RATIO: f64 = 0.85;
/// 整理后目标占比（对齐 CONTEXT_COMPACTION_TARGET_RATIO）。
pub const CONTEXT_COMPACTION_TARGET_RATIO: f64 = 0.1;

/// 是否应触发上下文整理（对齐 shouldCompactContext）：估算用量同样触发。
pub fn should_compact_context(used_tokens: u64, limit_tokens: u64) -> bool {
    limit_tokens > 0 && (used_tokens as f64 / limit_tokens as f64) >= CONTEXT_COMPACTION_TRIGGER_RATIO
}
// ── 事件驱动上下文触发器：f(used, limit) 纯函数 + 活窗口 ──────────────────────
/// 活上下文窗口（事件驱动）：前端在设置改窗口时立即推送。运行中的 run 读它而非
/// run 开始钉死的模型快照——used 或 limit 任一变化都立刻重算触发条件。0 = 未推送，
/// 回落到模型快照。
static LIVE_CONTEXT_LIMIT: AtomicU64 = AtomicU64::new(0);

pub fn live_context_limit() -> u64 {
    LIVE_CONTEXT_LIMIT.load(Ordering::SeqCst)
}

pub fn set_live_context_limit(limit: u64) {
    LIVE_CONTEXT_LIMIT.store(limit, Ordering::SeqCst);
    let _ = live_limit_sender().send(limit);
}

/// 事件驱动 push 通道（rxjs BehaviorSubject 的 Rust 等价物）：最新值 + 变化通知。
/// 前端改窗口时 set_live_context_limit 写入，进行中的流 select! 经 limit_rx.changed()
/// 立刻被唤醒重算触发——不等下一个 chunk/tick。
static LIVE_LIMIT_TX: OnceLock<tokio::sync::watch::Sender<u64>> = OnceLock::new();

fn live_limit_sender() -> &'static tokio::sync::watch::Sender<u64> {
    LIVE_LIMIT_TX.get_or_init(|| tokio::sync::watch::channel(0u64).0)
}

/// 订阅活窗口变化流：每条进行中的流一个 receiver，供 select! 使用。
pub fn live_limit_receiver() -> tokio::sync::watch::Receiver<u64> {
    live_limit_sender().subscribe()
}

/// 生效上下文窗口：前端推送的活值优先，为 0 时回落模型快照。
/// 压缩/截断触发与圆环分母同源于此。
pub fn effective_context_limit(model: &Value) -> u64 {
    let live = live_context_limit();
    if live > 0 {
        live
    } else {
        model_limit_tokens(model)
    }
}

/// 上下文压力档位（事件驱动触发器 f(used, limit) 的输出）：
/// - Truncate：占用 > 100，立刻压缩（摘要替换历史）；
/// - Normal：低于阈值，不动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextPressure {
    Normal,
    Compact,
    Truncate,
}

/// 统一触发器：(used, limit) 的纯函数。used 或 limit 任一变化都必须立刻重算。
/// 这是压缩/截断的唯一判定入口——流内、请求前、轮末全部走它，杜绝口径分叉。
pub fn evaluate_context_pressure(used_tokens: u64, limit_tokens: u64) -> ContextPressure {
    if limit_tokens == 0 {
        return ContextPressure::Normal;
    }
    let ratio = used_tokens as f64 / limit_tokens as f64;
    if ratio > 1.0 {
        ContextPressure::Truncate
    } else if ratio >= CONTEXT_COMPACTION_TRIGGER_RATIO {
        ContextPressure::Compact
    } else {
        ContextPressure::Normal
    }
}

/// 整理摘要篇幅的**下限**（窗口的 10%，对齐 contextCompactionOutputLimit）。
/// 上限是本函数返回值的 2 倍（窗口 20%），在 compact_context_epoch 里推导；
/// 两者构成「不得少于 / 不得超出」的区间，避免模型把「最多 N」读成「越短越好」。
pub fn context_compaction_output_limit(limit_tokens: u64) -> u64 {
    if limit_tokens == 0 {
        return 1;
    }
    ((limit_tokens as f64 * CONTEXT_COMPACTION_TARGET_RATIO).floor() as u64).max(1)
}

/// 上下文窗口溢出错误判定（对齐 isContextWindowOverflowError）。
pub fn is_context_window_overflow_error(message: &str) -> bool {
    if message.is_empty() {
        return false;
    }
    let lower = message.to_lowercase();
    [
        "exceeds the context window",
        "leaves no room to answer",
        "maximum context length",
        "prompt is too long",
        "too many tokens",
        "reduce the length of the messages",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern))
        || regex::Regex::new(r"context[_ ]?(?:length|window)[_ ]?(?:exceeded|overflow|too long)")
            .map(|regex| regex.is_match(&lower))
            .unwrap_or(false)
        || regex::Regex::new(r"上下文(?:窗口|长度).{0,8}(?:超出|超过|溢出)|(?:超出|超过|溢出).{0,8}上下文(?:窗口|长度)")
            .map(|regex| regex.is_match(message))
            .unwrap_or(false)
}

/// 从报错文本里抠出服务端真实窗口大小（对齐 parseContextWindowTokens）。
pub fn parse_context_window_tokens(message: &str) -> u64 {
    for pattern in [
        r"in the context \((\d[\d,_]*)\)",
        r"maximum context length is (\d[\d,_]*)",
        r"context window(?: size)?(?: of|:|=)?\s*(\d[\d,_]*)",
        r"context[_ ]?length[:\s]+(\d[\d,_]*)",
    ] {
        if let Ok(regex) = regex::Regex::new(&format!("(?i){pattern}")) {
            if let Some(captures) = regex.captures(message) {
                if let Some(value) = captures.get(1) {
                    let cleaned: String = value.as_str().chars().filter(|c| !matches!(c, ',' | '_' | ' ')).collect();
                    if let Ok(number) = cleaned.parse::<u64>() {
                        if number > 0 {
                            return number;
                        }
                    }
                }
            }
        }
    }
    0
}

/// 序列化整段上下文为归档文本（对齐 serializeContextEpoch）。
pub fn serialize_context_epoch(messages: &[Value]) -> String {
    messages
        .iter()
        .enumerate()
        .map(|(index, message)| {
            let role = message.get("role").and_then(Value::as_str).unwrap_or("user");
            let mut sections = vec![format!("--- message {} · {role} ---", index + 1)];
            if let Some(content) = message.get("content").and_then(Value::as_str) {
                sections.push(content.to_string());
            }
            if let Some(reasoning) = message.get("reasoning_content").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()) {
                sections.push(format!("[reasoning]\n{reasoning}"));
            }
            if let Some(calls) = message.get("tool_calls").and_then(Value::as_array).filter(|items| !items.is_empty()) {
                sections.push(format!("[tool_calls]\n{}", serde_json::to_string(calls).unwrap_or_default()));
            }
            if let Some(id) = message.get("tool_call_id").and_then(Value::as_str) {
                sections.push(format!("[tool_call_id] {id}"));
            }
            sections.join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn message_role(message: &Value) -> &str {
    message.get("role").and_then(Value::as_str).unwrap_or("user")
}

/// 程序级硬截断（对齐 hardTruncateContextEpoch）：只保留最近 14 条，返回丢弃条数。
pub fn hard_truncate_context_epoch(messages: &mut Vec<Value>) -> usize {
    const KEEP_TAIL: usize = 14;
    if messages.len() <= KEEP_TAIL + 1 {
        return 0;
    }
    let mut cursor = messages.len().saturating_sub(KEEP_TAIL).max(1);
    // 不能从 tool 结果开始：其对应的 assistant(tool_calls) 已被丢弃。
    while cursor < messages.len() && message_role(&messages[cursor]) == "tool" {
        cursor += 1;
    }
    let removed_count = cursor - 1;
    if removed_count == 0 {
        return 0;
    }
    let removed: Vec<Value> = messages.drain(1..cursor).collect();
    let removed_systems: Vec<Value> = removed.iter().filter(|message| message_role(message) == "system").cloned().collect();
    let removed_history: Vec<&Value> = removed.iter().filter(|message| message_role(message) != "system").collect();
    let digest: String = removed_history
        .iter()
        .rev()
        .take(8)
        .map(|message| {
            let role = message_role(message);
            let first_line = message
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(160)
                .collect::<String>();
            format!("- [{role}] {first_line}")
        })
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    let kept_tail = KEEP_TAIL.min(messages.len() - 1);
    let mut replacement: Vec<Value> = removed_systems;
    replacement.push(json!({
        "role": "user",
        "content": format!(
            "<compacted_context_epoch source=\"program_hard_truncate\">\n上下文接近上限且模型摘要不可用，运行时已执行程序级截断：保留最近 {kept_tail} 条消息，被丢弃内容已完整归档。\n被丢弃消息摘要：\n{digest}\n</compacted_context_epoch>\n请从保留的最新位置继续当前任务；若所需事实不在保留内容中，重新调用对应工具获取。"
        )
    }));
    messages.splice(1..1, replacement);
    removed_count
}

/// 客户端滑动窗口（对齐 slideContextWindowToBudget）：按 Token 预算从最早历史开始丢弃。
pub fn slide_context_window_to_budget(messages: &mut Vec<Value>, budget_tokens: u64) -> usize {
    if messages.len() <= 2 || budget_tokens == 0 {
        return 0;
    }
    let sizes: Vec<u64> = messages.iter().map(estimate_messages_context_tokens_single).collect();
    let mut total: u64 = sizes.iter().sum();
    if total <= budget_tokens {
        return 0;
    }
    // 首条 system 是前缀缓存锚点，永远钉在原位；末尾至少留一条。
    let mut cursor = 1;
    while cursor < messages.len() - 1 && total > budget_tokens {
        total -= sizes[cursor];
        cursor += 1;
    }
    // 首条保留消息不能是孤立 tool：整组 tool 结果跟着一起走。
    while cursor < messages.len() && message_role(&messages[cursor]) == "tool" {
        total -= sizes[cursor];
        cursor += 1;
    }
    let removed_count = cursor - 1;
    if removed_count == 0 {
        return 0;
    }
    let removed: Vec<Value> = messages.drain(1..cursor).collect();
    let removed_systems: Vec<Value> = removed.iter().filter(|message| message_role(message) == "system").cloned().collect();
    let removed_history: Vec<&Value> = removed.iter().filter(|message| message_role(message) != "system").collect();
    let digest: String = removed_history
        .iter()
        .rev()
        .take(8)
        .map(|message| {
            let role = message_role(message);
            let first_line = message
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(160)
                .collect::<String>();
            format!("- [{role}] {first_line}")
        })
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    let kept_count = messages.len() - 1;
    let mut replacement: Vec<Value> = removed_systems;
    replacement.push(json!({
        "role": "user",
        "content": format!(
            "<compacted_context_epoch source=\"client_window_slide\" keep_ratio=\"0.5\">\n模型服务报告本次请求放不下上下文窗口，整理请求同样放不下，运行时已在客户端直接滑动窗口：丢弃最早的 {removed_count} 条消息，保留最近 {kept_count} 条（约 {total} Token）。\n被丢弃消息摘要：\n{digest}\n</compacted_context_epoch>\n请从保留的最新位置继续当前任务；若所需事实不在保留内容中，重新调用对应工具获取。"
        )
    }));
    messages.splice(1..1, replacement);
    removed_count
}

fn estimate_messages_context_tokens_single(message: &Value) -> u64 {
    let mut total = 0;
    if let Some(content) = message.get("content").and_then(Value::as_str) {
        total += estimate_text_tokens(content);
    }
    if let Some(calls) = message
        .get("tool_calls")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
    {
        total += estimate_text_tokens(&serde_json::to_string(calls).unwrap_or_default());
    }
    total
}

/// 估算整个消息数组的上下文占用：压缩收尾后刷新上下文环用。
/// 压缩前的实测值已失效，这里给出压缩后消息集的真实量级（估算），
/// 下一次请求的 live 实测到达后覆盖。
pub fn estimate_messages_context_tokens(messages: &[Value]) -> u64 {
    messages
        .iter()
        .map(estimate_messages_context_tokens_single)
        .sum()
}

/// 整理失败后的兑底（对齐 shrinkContextAfterCompactionFailure）：溢出先滑动，否则硬截断。
pub fn shrink_context_after_compaction_failure(
    messages: &mut Vec<Value>,
    model: &Value,
    error_message_text: &str,
) -> (usize, usize) {
    if is_context_window_overflow_error(error_message_text) {
        let limit_tokens = effective_context_limit(model).max(parse_context_window_tokens(error_message_text));
        if limit_tokens > 0 {
            let slid = slide_context_window_to_budget(messages, (limit_tokens as f64 * 0.5) as u64);
            if slid > 0 {
                return (slid, 0);
            }
        }
    }
    (0, hard_truncate_context_epoch(messages))
}

/// 占用驱动的截断（>100%）：按活窗口 50% 预算滑动窗口丢弃最早历史；
/// 滑不动（消息太少/单条太大）时硬截断兜底。返回丢弃条数（0 = 无需或无法截断）。
/// 与 shrink_context_after_compaction_failure 的区别：本函数由占用比例触发，
/// 不依赖服务端溢出错误——用户改小窗口导致 used/limit > 100% 时立刻走这里。
pub fn truncate_context_over_budget(messages: &mut Vec<Value>, limit_tokens: u64) -> usize {
    if limit_tokens == 0 {
        return 0;
    }
    let budget = (limit_tokens as f64 * 0.5) as u64;
    let slid = slide_context_window_to_budget(messages, budget);
    if slid > 0 {
        return slid;
    }
    hard_truncate_context_epoch(messages)
}

/// 模型上下文窗口上限（对齐 model.contextLength || model.maxContextLength || 0）。
pub fn model_limit_tokens(model: &Value) -> u64 {
    model
        .get("contextLength")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .or_else(|| model.get("maxContextLength").and_then(Value::as_u64).filter(|value| *value > 0))
        .unwrap_or(0)
}

/// 上下文整理（对齐 compactContextEpoch）：在现有历史尾部追加整理指令，
/// 让服务端前缀缓存全程命中；返回（摘要、usage、归档文本）。
pub async fn compact_context_epoch(
    model: &Value,
    messages: &[Value],
    stop_flag: Arc<AtomicBool>,
    on_usage_progress: &mut (dyn FnMut(Value) + Send + '_),
) -> Result<(String, Value, String), String> {
    let limit_tokens = effective_context_limit(model);
    let archive = serialize_context_epoch(messages);
    let target_tokens = context_compaction_output_limit(limit_tokens);
    // 摘要篇幅必须是「区间」而不是纯上限：旧指令只写「最多 N Token」，对本地模型
    // 等于「越短越安全」，实测 171K Token 的历史只换来 2927 字符（≈2200 Token），
    // 只用了额度的 6%、窗口的 0.6%——上下文从 85% 直接塌到 2%，精确路径/行号这类
    // 关键事实最先被抹掉。现按窗口的 10%–20% 定区间：不得少于下限，不得超出上限。
    let floor_tokens = target_tokens;
    let ceiling_tokens = (target_tokens * 2).max(floor_tokens + 1);
    let mut compact_model = model.clone();
    if let Some(object) = compact_model.as_object_mut() {
        object.insert("thinkingMode".into(), json!("off"));
        // 整理请求自身不得再触发「实时压缩中断」。它的 prompt 就是刚刚越过 85%
        // 阈值的整段历史——若沿用同一阈值做流内判定，第一个限频 tick（≈1s，
        // last_estimate_at 预置为 now-2s、live 线程 250ms 就填好 prompt_tokens）
        // 就会把它自己 break 掉：此刻正文还没开始生成，summary 为空 →
        // Err("上下文整理未返回有效摘要") → UI 恒显「上下文整理失败，保留当前状态」，
        // 而历史并未缩减，下一轮原样重发同一请求（实测 body 日志里三条逐字节
        // 相同的压缩请求，各 316 条消息 / 171194 prompt token）。服务端本身其实
        // 每次都正常产出了 2400-2800 字摘要（stream:false 重放 200 可证）。
        // context_limit_tokens 在 stream_chat_completion 内只服务压缩判定，
        // 置 0 即让两处 `context_limit_tokens > 0` 短路，关闭该中断。
        object.insert("contextLength".into(), json!(0));
        object.insert("maxContextLength".into(), json!(0));
    }
    let mut request_messages: Vec<Value> = messages.to_vec();
    request_messages.push(json!({
        "role": "user",
        "content": format!(
            "<runtime_context_compaction>请把上方整段当前任务状态整理为一份可独立接续的中文状态摘要。篇幅：{floor_tokens}–{ceiling_tokens} Token，不得少于 {floor_tokens} Token——宁可写满，也不要为了缩短而合并、概括或省略条目。必须逐项纳入：当前目标；用户补充（尽量保留原话）；任务清单每一项的状态；所有出现过的精确路径与行号；已发生的文件改动；有效工具结果及其关键数据；失败原因与已排除的无效尝试；硬约束；已作决定；尚未完成的下一步（含可直接续用的调用参数与起点行号）。删去的只能是重复推理、寒暄和失效尝试，不能是事实。输出只能包含摘要正文，禁止调用工具、回答用户或补写任务结果。</runtime_context_compaction>"
        )
    }));
    let result = stream_chat_completion(
        &compact_model,
        &request_messages,
        None,
        true,
        Some(ceiling_tokens),
        "auto",
        stop_flag,
        None,
        &mut |_| {},
        &mut |_| {},
        on_usage_progress,
        &mut |_| {},
        "",
    )
    .await?;
    let summary = result.content.trim().to_string();
    let summary = if summary.is_empty() {
        result.reasoning.trim().to_string()
    } else {
        summary
    };
    if summary.is_empty() {
        return Err("上下文整理未返回有效摘要".into());
    }
    let usage = result.usage.unwrap_or_else(|| json!({ "promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "estimated": true }));
    Ok((summary, usage, archive))
}

/// chat/agent 共用的上下文追踪器：实时 usage 进度 → contextState 事件 + 会话级账本。
pub struct ContextTracker {
    ledger: UsageLedger,
    latest: Option<Value>,
    latest_usage: Option<Value>,
    recorded_request_usage: Option<Value>,
    /// 任务级（一条用户消息内跨 agent 轮次）已完成轮次的输出 token 累计。
    /// 计数条是任务口径：输入=当前上下文（随轮次增长），输出也必须跨轮累加，
    /// 不能每轮 LLM 调用一开始就清 0。
    round_output_base: u64,
    /// 同 round_output_base，但累计的是「每一次模型请求的输入」。
    /// Agent Run 口径（对齐 OpenAI Agents SDK usage）：输入 = Σ I_n，不是最后
    /// 一次请求的 I_N——工具循环里每轮 prompt 都包含前文，但每轮都真实占用了一次
    /// 输入计费，必须逐次累加。
    round_prompt_base: u64,
    /// 同 round_prompt_base，累计每次请求的前缀命中（C = Σ C_n）。
    round_cached_base: u64,
    /// 本轮流式期间 live 实测帧（/slots 轮询、带 _live_cached 标记）里见过的最大
    /// cachedPromptTokens。流尾终值帧不可靠：可能缺缓存字段（timings 帧无 cache_n），
    /// 也可能显式上报偏小的 cached_tokens=0；finish_round 累加任务级 ΣC 时与终值取
    /// max，否则整轮命中被加成 0（实测事故：ΣC 显示成了单次值 ×2 次）。
    round_cached_seen: u64,
    pub compaction_pending: bool,
}

impl Default for ContextTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl ContextTracker {
    pub fn new() -> Self {
        Self {
            ledger: UsageLedger::default(),
            latest: None,
            latest_usage: None,
            recorded_request_usage: None,
            round_output_base: 0,
            round_prompt_base: 0,
            round_cached_base: 0,
            round_cached_seen: 0,
            compaction_pending: false,
        }
    }

    /// 每轮开始时重置本轮增量记账基线（对齐 recordedRequestUsage = undefined）。
    pub fn reset_round(&mut self) {
        self.recorded_request_usage = None;
        self.round_cached_seen = 0;
    }

    pub fn visible_usage(&self) -> Value {
        // 流式期间优先返回最近一次 usage（含每秒估算，estimated=true）——Basalt 的
        // usage/timings 只在流尾出现，没有这层缓存的话 prefill 与整个生成期间计数条
        // 都是空的，结束时才一次性跳出。轮末实测值会覆盖估算值；多轮会话的累计账本
        // 由 UsageLedger 负责（估算不入账，不会双计）。
        if let Some(latest) = self.latest_usage.as_ref() {
            return latest.clone();
        }
        self.ledger.visible()
    }

    /// 整理请求流式期间的展示基线：任务级输入/输出/缓存命中的累计值。
    /// 只读取不入账：整理请求的账由调用方在流尾用 record_usage 一次性记，避免双计。
    pub fn compaction_display_base(&self) -> (u64, u64, u64) {
        (self.round_prompt_base, self.round_output_base, self.round_cached_base)
    }

    /// 整理请求的 usage 直接入账（对齐 recordWebUsage(compacted.usage)，非增量）。
    pub fn record_usage(&mut self, usage: &Value) {
        if !usage.get("estimated").and_then(Value::as_bool).unwrap_or(false) {
            self.ledger.record(usage);
            // 整理请求也是本次 Agent Run 内的一次真实模型调用，同样计入 Σ I / Σ O / Σ C。
            self.round_output_base += usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
            self.round_prompt_base += usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
            self.round_cached_base += usage.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
        }
    }

    pub fn latest_context_state(&self) -> Option<&Value> {
        self.latest.as_ref()
    }

    /// 流式期间实时进度（对齐 onUsageProgress）：实测值增量入账，
    /// 返回应发射的 contextState；无实测时仅更新估算状态。
    pub fn on_usage_progress(&mut self, usage: Value) -> Option<Value> {
        let estimated = usage.get("estimated").and_then(Value::as_bool).unwrap_or(false);
        if !estimated {
            let delta = match &self.recorded_request_usage {
                Some(previous) => usage_delta(&usage, previous),
                None => usage.clone(),
            };
            self.ledger.record(&delta);
            self.recorded_request_usage = Some(usage.clone());
            // 记住本轮 live /slots 实测帧里最大的缓存命中。流尾终值帧不可靠：
            // 可能缺缓存字段（timings 帧无 cache_n），也可能显式上报 0（usage chunk
            // 的 cached_tokens 实测会偏小——live 轮询看到 93,887 命中、终值帧记 0，
            // 整轮命中被加成 0 的事故）。finish_round 累加 ΣC 时取 max(终值, 本值)。
            // 只认带 _live_cached 标记的帧（slot.reused 服务端实测）：上一轮基线
            // 兜底的帧不进 seen，冷缓存任务（服务端重启后第一轮）会被旧 reused 虚增。
            if usage.get("_live_cached").and_then(Value::as_bool).unwrap_or(false) {
                if let Some(cached) = usage.get("cachedPromptTokens").and_then(Value::as_u64) {
                    self.round_cached_seen = self.round_cached_seen.max(cached);
                }
            }
        }
        // 缓存最近一次 usage（含估算）供 visible_usage 流式期间展示；
        // 估算只在没有更新实测值时生效（实测值总是后到、覆盖估算）。
        // 展示口径是任务级：completionTokens/totalTokens 加上已完成轮次的输出
        // 累计（round_output_base），计数条输出跨轮不清 0；账本记账仍用原值不重复计。
        // 展示口径是任务级（一次 Agent Run）：输入/输出/缓存命中全部按
        // I = Σ I_n、O = Σ O_n、C = Σ C_n 展示，总量 T = I + O。
        // 旧实现只给输出加了 round_output_base，输入停在最后一次请求的 I_N，
        // 于是「输出跳得很快、输入永远不涨」——账本 UsageLedger 里其实始终
        // 是正确的累加值，只是这条展示通道把它绕过去了。
        let mut display = usage.clone();
        // 内部来源标记不进渲染层/落盘（数据在 tracker 内已被 round_cached_seen 消费）。
        if let Some(object) = display.as_object_mut() {
            object.remove("_live_cached");
        }
        let round_prompt = display.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let round_completion = display.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        let round_cached = display.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
        let prompt_total = round_prompt + self.round_prompt_base;
        let completion_total = round_completion + self.round_output_base;
        display["promptTokens"] = json!(prompt_total);
        display["completionTokens"] = json!(completion_total);
        display["totalTokens"] = json!(prompt_total + completion_total);
        if round_cached + self.round_cached_base > 0 {
            display["cachedPromptTokens"] = json!((round_cached + self.round_cached_base).min(prompt_total));
        }
        if !estimated || self.latest_usage.as_ref().map(|v| v.get("estimated").and_then(Value::as_bool).unwrap_or(false)).unwrap_or(true) {
            self.latest_usage = Some(display);
        }
        let prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let completion = usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        self.latest = Some(json!({
            "usedTokens": prompt + completion,
            "limitTokens": 0,
            "estimated": estimated,
            "compacting": false,
            "updatedAt": crate::state::now_ms()
        }));
        self.latest.as_ref().cloned()
    }

    /// 轮末终值（对齐 completion.contextTokens = prompt + completion）：
    /// 入账最终增量、刷新 contextState、按 85% 阈值置压缩待办。
    /// 新任务开场基线：上一轮服务端实测的 prompt/cached（cache.json 真实值，
    /// 跨重启）。计数条/上下文环开局即停留真实值，本轮 live 实测到达后覆盖——
    /// 上下文计数全程不估算。
    pub fn seed_measured_baseline(&mut self, prompt: u64, cached: u64) {
        if prompt == 0 {
            return;
        }
        self.latest_usage = Some(json!({
            "promptTokens": prompt,
            "cachedPromptTokens": cached,
            "completionTokens": 0,
            "totalTokens": prompt,
            "estimated": false,
        }));
        self.latest = Some(json!({ "usedTokens": prompt, "estimated": false }));
    }

    pub fn finish_round(&mut self, model: &Value, final_usage: Option<&Value>) -> Option<Value> {
        let Some(usage) = final_usage else { return self.latest.as_ref().cloned() };
        if !usage.get("estimated").and_then(Value::as_bool).unwrap_or(false) {
            let delta = match &self.recorded_request_usage {
                Some(previous) => usage_delta(usage, previous),
                None => usage.clone(),
            };
            self.ledger.record(&delta);
            // 任务级累计 += 本轮实测（下一轮的展示值以此为基线）：输入、输出、
            // 缓存命中三项必须同时累加，否则计数条会出现「输出跳、输入不跳」。
            // 缓存命中 = max(流尾终值, 本轮 live 实测最大值)：终值帧可能缺字段，
            // 也可能显式上报偏小的 cached_tokens=0（Basalt usage chunk 实测行为），
            // 轮内 /slots 轮询帧是服务端实时 reused，两边取大才不丢整轮命中；
            // 真冷缓存时 live 帧 reused=0/缺，seen 保持 0，不会虚增。
            self.round_output_base += usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
            let round_prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
            self.round_prompt_base += round_prompt;
            let final_cached = usage.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
            let round_cached = final_cached.max(self.round_cached_seen).min(round_prompt);
            self.round_cached_base += round_cached;
            // 诊断：本轮 ΣC 累加的三路证据同屏落盘（lyra-usage-progress.log），
            // 事后「缓存命中只显示最后一轮」可直接判定是终值、seen 还是基线缺数。
            {
                let path = std::env::current_exe()
                    .ok()
                    .and_then(|exe| exe.parent().map(|p| p.join("lyra-usage-progress.log")))
                    .unwrap_or_else(|| std::path::PathBuf::from("lyra-usage-progress.log"));
                use std::io::Write;
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                    let _ = writeln!(
                        f,
                        "finish: {{\"promptTokens\":{},\"finalCached\":{},\"liveSeen\":{},\"cachedAdded\":{},\"baseAfter\":{}}}",
                        round_prompt,
                        final_cached,
                        self.round_cached_seen,
                        round_cached,
                        self.round_cached_base
                    );
                }
            }
            self.round_cached_seen = 0;
        }
        let prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let completion = usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        let limit_tokens = effective_context_limit(model);
        self.latest = Some(json!({
            "usedTokens": prompt + completion,
            "limitTokens": limit_tokens,
            "estimated": usage.get("estimated").and_then(Value::as_bool).unwrap_or(false),
            "compacting": false,
            "updatedAt": crate::state::now_ms()
        }));
        if let Some(state) = self.latest.as_ref() {
            let used = state.get("usedTokens").and_then(Value::as_u64).unwrap_or(0);
            self.compaction_pending = should_compact_context(used, limit_tokens);
        }
        self.latest.as_ref().cloned()
    }

    /// 把 on_usage_progress 产生的状态补上模型窗口上限（Electron 版在事件里带 limitTokens）。
    /// 同时回写 self.latest：压缩收尾/落盘读取 latest 时携带真实窗口值而非 0，
    /// 保证圆环分母与压缩触发分母同源。
    pub fn with_limit(&mut self, mut state: Value, model: &Value) -> Value {
        let limit = effective_context_limit(model);
        if let Some(object) = state.as_object_mut() {
            object.insert("limitTokens".into(), json!(limit));
        }
        if let Some(latest) = self.latest.as_mut() {
            if let Some(object) = latest.as_object_mut() {
                object.insert("limitTokens".into(), json!(limit));
            }
        }
        state
    }

    /// 压缩/截断后用整理后的估算占用刷新 latest 并清闩锁。请求前重算读取
    /// latest.usedTokens——不刷新会读到压缩前的高值，导致重复压缩/截断。
    pub fn note_context_after_compaction(&mut self, estimated_used: u64, limit_tokens: u64) {
        self.latest = Some(json!({
            "usedTokens": estimated_used,
            "limitTokens": limit_tokens,
            "estimated": true,
            "compacting": false,
            "updatedAt": crate::state::now_ms()
        }));
        self.compaction_pending = false;
    }
}

// ── 会话级连续上下文账本（对齐 agent.ts conversationLedgers）──
// 命中时直接在上轮完整数组尾部追加，提示词前缀逐字节延续，后端自动前缀缓存全程命中。

const CONVERSATION_LEDGER_LIMIT: usize = 50;

fn conversation_ledger() -> &'static Mutex<HashMap<String, (u64, Vec<Value>)>> {
    static LEDGER: OnceLock<Mutex<HashMap<String, (u64, Vec<Value>)>>> = OnceLock::new();
    LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

// 账本持久化目录（lib.rs setup 初始化）：内存账本随进程重启清零，重启后首条
// 消息从渲染层散文历史重建数组——<completed_history_input> 包装、无 tool_calls，
// 从 [1] 起整条分叉，前缀缓存一次跌回 50-60%（实测 98% → 56.6%）。落盘后
// 账本跨重启延续，前缀逐字节继续，缓存不掉档。
static LEDGER_DIR: OnceLock<std::path::PathBuf> = OnceLock::new();

pub fn init_conversation_ledger_dir(dir: std::path::PathBuf) {
    std::fs::create_dir_all(&dir).ok();
    let _ = LEDGER_DIR.set(dir);
}

fn ledger_file_path(key: &str) -> Option<std::path::PathBuf> {
    let dir = LEDGER_DIR.get()?;
    let safe: String = key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    Some(dir.join(format!("{safe}.json")))
}

fn read_ledger_file(key: &str) -> Option<Vec<Value>> {
    let text = std::fs::read_to_string(ledger_file_path(key)?).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_ledger_file(key: &str, messages: &[Value]) {
    let Some(path) = ledger_file_path(key) else { return };
    let Ok(text) = serde_json::to_string(messages) else { return };
    // 先写临时文件再改名：崩溃时不会读到半截 JSON。
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// 取出某会话上轮的完整消息数组；内存未命中（进程重启/LRU 淘汰）回退磁盘账本；
/// 都不存在时返回 None，调用方回退重建式 prompt。
pub fn take_conversation_ledger(key: &str) -> Option<Vec<Value>> {
    if let Some((_, messages)) = conversation_ledger().lock().unwrap().remove(key) {
        trace(&format!("[ledger-take] mem key={key} count={}", messages.len()));
        return Some(messages);
    }
    let file = read_ledger_file(key);
    trace(&format!("[ledger-take] file key={key} count={}", file.as_ref().map(|m| m.len()).unwrap_or(0)));
    file
}

/// 把本轮消息数组写回会话账本（内存 + 磁盘），后续轮次直接复用；
/// 超出上限时淘汰最旧条目。
pub fn register_conversation_ledger(key: &str, messages: Vec<Value>) {
    write_ledger_file(key, &messages);
    let mut ledgers = conversation_ledger().lock().unwrap();
    ledgers.insert(key.to_string(), (crate::state::now_ms() as u64, messages));
    while ledgers.len() > CONVERSATION_LEDGER_LIMIT {
        if let Some(oldest) = ledgers.iter().min_by_key(|(_, (updated_at, _))| *updated_at).map(|(key, _)| key.clone()) {
            ledgers.remove(&oldest);
        } else {
            break;
        }
    }
}

#[allow(dead_code)]
pub fn drop_conversation_ledger(key: &str) {
    conversation_ledger().lock().unwrap().remove(key);
    if let Some(path) = ledger_file_path(key) {
        let _ = std::fs::remove_file(path);
    }
}

/// 账本续用时清理中间残留的旧 <turn_boundary> 系统消息（对齐 stripStaleTurnBoundaries）。
pub fn strip_stale_turn_boundaries(messages: &mut Vec<Value>) {
    for index in (1..messages.len()).rev() {
        let is_stale_boundary = messages[index].get("role").and_then(Value::as_str) == Some("system")
            && messages[index]
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .starts_with("<turn_boundary>");
        if is_stale_boundary {
            messages.remove(index);
        }
    }
}

/// 账本续用时若尾部停在孤立的 tool 结果（上轮在工具步骤处被停止），补一条 assistant
/// 占位保证 tool_calls→tool 协议合法（对齐 Electron closeDanglingToolTurn）。
/// 没有这一步时部分模型会把占位语义当成自己的任务照抄进回复——
/// 「（上一轮在工具步骤处被停止，该任务已结束，等待新指令。）」就是这么泄漏的。
pub fn close_dangling_tool_turn(messages: &mut Vec<Value>) {
    if messages.last().and_then(Value::as_object).and_then(|m| m.get("role")).and_then(Value::as_str) == Some("tool") {
        messages.push(json!({
            "role": "assistant",
                        "content": ""
        }));
    }
}

/// 与 Electron 版 samplingBodyParams 等价：按字段下发采样参数，缺省即不发送。
pub fn sampling_body_params(model: &Value) -> Value {
    let mut params = Map::new();
    let Some(sampling) = model.get("sampling").filter(|value| value.is_object()) else {
        return json!({});
    };
    if let Some(value) = sampling.get("temperature").and_then(Value::as_f64) {
        params.insert("temperature".into(), json!(value));
    }
    if let Some(value) = sampling.get("topP").and_then(Value::as_f64) {
        params.insert("top_p".into(), json!(value));
    }
    if let Some(value) = sampling.get("topK").and_then(Value::as_f64).filter(|value| *value > 0.0) {
        params.insert("top_k".into(), json!(value));
    }
    if let Some(value) = sampling.get("repeatPenalty").and_then(Value::as_f64).filter(|value| *value > 1.0) {
        params.insert("repeat_penalty".into(), json!(value));
    }
    if let Some(value) = sampling.get("presencePenalty").and_then(Value::as_f64).filter(|value| *value != 0.0) {
        params.insert("presence_penalty".into(), json!(value));
    }
    if let Some(value) = sampling.get("dryMultiplier").and_then(Value::as_f64).filter(|value| *value > 0.0) {
        params.insert("dry_multiplier".into(), json!(value));
    }
    if let Some(value) = sampling.get("dryBase").and_then(Value::as_f64) {
        params.insert("dry_base".into(), json!(value));
    }
    if let Some(value) = sampling.get("dryAllowedLength").and_then(Value::as_f64) {
        params.insert("dry_allowed_length".into(), json!(value));
    }
    if let Some(value) = sampling.get("dryPenaltyLastN").and_then(Value::as_f64).filter(|value| *value > 0.0) {
        params.insert("dry_penalty_last_n".into(), json!(value));
    }
    Value::Object(params)
}

/// 思考开关：thinkingMode on/off → chat_template_kwargs.enable_thinking；
/// reasoningEffort → 顶层 reasoning_effort。auto/缺省不发送。
pub fn thinking_body_params(model: &Value, disable_thinking: bool) -> Value {
    let mut params = Map::new();
    let mode = model.get("thinkingMode").and_then(Value::as_str).unwrap_or("auto");
    // 调试：把实际收到的 thinking 参数写文件（cargo-dev 不捕获子进程 stderr）。
    {
        let effort = model.get("reasoningEffort").and_then(Value::as_str).unwrap_or("(missing)");
        let effort_options = model.get("reasoningOptions").map(|v| v.to_string()).unwrap_or_else(|| "(none)".into());
        let line = format!("thinkingMode={mode} reasoningEffort={effort} reasoningOptions={effort_options} disable_thinking={disable_thinking}\n");
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open("C:/Users/ADMIN/AppData/Local/Temp/lyra-thinking.log") {
            use std::io::Write;
            let _ = file.write_all(line.as_bytes());
        }
    }
    let enable = if disable_thinking {
        Some(false)
    } else {
        match mode {
            "on" => Some(true),
            "off" => Some(false),
            _ => None,
        }
    };
    if let Some(enable) = enable {
        params.insert(
            "chat_template_kwargs".into(),
            json!({ "enable_thinking": enable, "preserve_thinking": enable }),
        );
    }
    if !disable_thinking {
        if let Some(effort) = model.get("reasoningEffort").and_then(Value::as_str) {
            params.insert("reasoning_effort".into(), json!(effort));
        }
    }
    Value::Object(params)
}

/// 把全部 system 片段合并进首条 system（对齐 Electron 版 normalizeSystemMessageOrder）：
/// llama.cpp 等模板只接受一条且必须居首的 system；运行时引导产生的中途 system
/// 在序列化前归并，避免模板报错与前缀缓存分叉。
pub fn normalize_system_message_order(messages: &[Value]) -> Vec<Value> {
    let system_messages: Vec<&Value> = messages
        .iter()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
        .collect();
    if system_messages.is_empty() {
        return messages.to_vec();
    }
    let merged: String = system_messages
        .iter()
        .filter_map(|message| message.get("content").and_then(Value::as_str))
        .map(str::trim)
        .filter(|content| !content.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut result: Vec<Value> = Vec::with_capacity(messages.len());
    let mut first_system_done = false;
    for message in messages {
        if message.get("role").and_then(Value::as_str) == Some("system") {
            if !first_system_done {
                let mut normalized = message.clone();
                if let Some(object) = normalized.as_object_mut() {
                    object.insert("content".into(), json!(merged));
                }
                result.push(normalized);
                first_system_done = true;
            }
            continue;
        }
        result.push(message.clone());
    }
    result
}

fn chat_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    }
}

// ── 工具参数修复（对齐 Electron 版 tool-json.ts）──────────────────────────────
// 只修复本地模型 function call 里确定性的 JSON 损伤：半引号键、裸键、
// 数组项缺花括号、尾逗号；修好的对象仍要过各工具的 schema 校验。

fn clean_tool_json(value: &str) -> String {
    let fence_open = regex::Regex::new(r"(?i)^```(?:json)?\s*").unwrap();
    let fence_close = regex::Regex::new(r"(?i)\s*```$").unwrap();
    let without_open = fence_open.replace(value.trim(), "").to_string();
    fence_close.replace(&without_open, "").trim().to_string()
}

fn normalize_malformed_keys(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let half_quoted = regex::Regex::new(r#"^([A-Za-z_][\w.-]*)"\s*:"#).unwrap();
    let bare_key = regex::Regex::new(r"^([A-Za-z_][\w.-]*)\s*:").unwrap();
    let mut output = String::new();
    let mut index = 0usize;
    while index < chars.len() {
        let character = chars[index];
        if character == '"' {
            let start = index;
            index += 1;
            while index < chars.len() {
                if chars[index] == '\\' {
                    index += 2;
                    continue;
                }
                if chars[index] == '"' {
                    index += 1;
                    break;
                }
                index += 1;
            }
            output.extend(chars[start..index.min(chars.len())].iter());
            continue;
        }
        if character != '{' && character != '[' && character != ',' {
            output.push(character);
            index += 1;
            continue;
        }
        output.push(character);
        index += 1;
        let whitespace_start = index;
        while index < chars.len() && chars[index].is_whitespace() {
            index += 1;
        }
        output.extend(chars[whitespace_start..index].iter());
        let remainder: String = chars[index..].iter().collect();
        let Some(caps) = half_quoted.captures(&remainder).or_else(|| bare_key.captures(&remainder)) else {
            continue;
        };
        let key = caps.get(1).map(|value| value.as_str()).unwrap_or_default();
        output.push_str(&format!("\"{key}\":"));
        index += caps.get(0).map(|value| value.as_str().chars().count()).unwrap_or(0);
    }
    output
}

fn wrap_bare_array_objects(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let bare_object = regex::Regex::new(r#""(?:\\.|[^"\\])+"\s*:"#).unwrap();
    let mut output: Vec<char> = Vec::new();
    let mut array_frames: Vec<bool> = Vec::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut index = 0usize;
    while index < chars.len() {
        let character = chars[index];
        if in_string {
            output.push(character);
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == '"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if character == '"' {
            in_string = true;
            output.push(character);
            index += 1;
            continue;
        }
        if character == '[' {
            output.push(character);
            let mut cursor = index + 1;
            while cursor < chars.len() && chars[cursor].is_whitespace() {
                output.push(chars[cursor]);
                cursor += 1;
            }
            let remainder: String = chars[cursor..].iter().collect();
            let inserted = bare_object.is_match(&remainder);
            if inserted {
                output.push('{');
            }
            array_frames.push(inserted);
            index = cursor;
            continue;
        }
        if character == ']' {
            let inserted = array_frames.pop().unwrap_or(false);
            if inserted {
                let mut cursor = output.len();
                while cursor > 0 && output[cursor - 1].is_whitespace() {
                    cursor -= 1;
                }
                if output.get(cursor).copied() != Some('}') {
                    output.push('}');
                }
            }
            output.push(character);
            index += 1;
            continue;
        }
        output.push(character);
        index += 1;
    }
    output.into_iter().collect()
}

fn remove_trailing_commas(value: &str) -> String {
    regex::Regex::new(r",\s*([}\]])").unwrap().replace_all(value, "$1").to_string()
}

fn parse_tool_object(value: &str) -> Option<Value> {
    let parsed = serde_json::from_str::<Value>(value).ok()?;
    if parsed.is_object() { Some(parsed) } else { None }
}

/// 修复式解析工具参数（对齐 parseToolArgumentsJson）：四个候选依次尝试，
/// 全部失败返回 None（调用方回退 `_raw`）。
pub fn parse_tool_arguments_json(value: &str) -> Option<Value> {
    let cleaned = clean_tool_json(value);
    let normalized_keys = normalize_malformed_keys(&cleaned);
    let wrapped_arrays = wrap_bare_array_objects(&normalized_keys);
    let mut candidates: Vec<String> = vec![
        cleaned,
        normalized_keys,
        wrapped_arrays.clone(),
        remove_trailing_commas(&wrapped_arrays),
    ];
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    candidates.retain(|item| seen.insert(item.clone()));
    for candidate in &candidates {
        if let Some(parsed) = parse_tool_object(candidate) {
            return Some(parsed);
        }
    }
    None
}

// ── 私有模型输出清理（对齐 Electron 版 protocol-output.ts）────────────────────

/// 去掉 <tool_code> 块（闭合与未闭合）、调试用结构统计 details 块，
/// 以及「不好意思，好像出错了…」等模型自述尾巴。
pub fn strip_private_model_output(value: &str) -> String {
    // 固定标签名直接写死（regex crate 不支持反向引用 \1）。
    let closed = regex::Regex::new(r"(?iu)<tool_code\b[^>]*>[\s\S]*?</tool_code\s*>").unwrap();
    let unclosed = regex::Regex::new(r"(?iu)<(tool_code)\b[^>]*>[\s\S]*$").unwrap();
    let stats = regex::Regex::new(
        r"(?iu)<details\b[^>]*>\s*<summary\b[^>]*>\s*本次会话结构统计（仅调试用）\s*</summary>[\s\S]*?</details\s*>",
    )
    .unwrap();
    let tails = regex::Regex::new(
        r"(?iu)(?:不好意思，好像出错了。希望以下内容对你有帮助|任务类型判断错误，导致工具调用不符合预期|##\s*工作流提示)[\s\S]*$",
    )
    .unwrap();
    let text = closed.replace_all(value, "").to_string();
    let text = unclosed.replace_all(&text, "").to_string();
    let text = stats.replace_all(&text, "").to_string();
    tails.replace_all(&text, "").trim().to_string()
}

// ── tool_choice 兼容（对齐 Electron 版 tool-choice-compat.ts）─────────────────

fn is_deepseek_model_name(model_name: &str) -> bool {
    regex::Regex::new(r"(?i)(?:^|[^a-z0-9])deepseek(?:[^a-z0-9]|$)")
        .unwrap()
        .is_match(model_name.trim())
}

fn is_local_endpoint(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url) else { return false };
    matches!(url.host_str(), Some("127.0.0.1") | Some("localhost") | Some("::1"))
}

/// 远程 DeepSeek（非本地端点且思考未关）不接受 tool_choice，置 None；
/// 其余原样返回 requested。
pub fn resolve_compatible_tool_choice(model: &Value, requested: &str) -> Option<String> {
    let model_name = model.get("model").and_then(Value::as_str).unwrap_or_default();
    let base_url = model.get("baseUrl").and_then(Value::as_str).unwrap_or_default();
    let thinking_mode = model.get("thinkingMode").and_then(Value::as_str);
    if is_deepseek_model_name(model_name) && !is_local_endpoint(base_url) && thinking_mode != Some("off") {
        return None;
    }
    Some(requested.to_string())
}

/// 对齐 compatibleToolRequest：tool_choice 被降级为 undefined 时，在消息尾部
/// 追加一条 user 提醒（必须是 user——system 会被归并进首条 system，作废前缀缓存）。
fn compatible_tool_request(
    model: &Value,
    messages: &[Value],
    tools: &Value,
    requested: &str,
) -> (Vec<Value>, Option<String>) {
    let choice = resolve_compatible_tool_choice(model, requested);
    if choice.as_deref() == Some(requested) {
        return (messages.to_vec(), choice);
    }
    let names: Vec<String> = tools
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|tool| tool.get("function").and_then(|f| f.get("name")).and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let mut result = messages.to_vec();
    result.push(json!({
        "role": "user",
        "content": format!("当前步骤必须调用一个可用工具后再继续，禁止直接结束任务。可用工具：{}", names.join("、"))
    }));
    (result, choice)
}

// ── 远程模型运行时（对齐 Electron 版 remote-model-runtime.ts）────────────────

#[allow(dead_code)]
fn is_remote_openai_endpoint(model: &Value) -> bool {
    if model.get("provider").and_then(Value::as_str) != Some("openai") {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(model.get("baseUrl").and_then(Value::as_str).unwrap_or_default()) else {
        return false;
    };
    !matches!(url.host_str(), Some("127.0.0.1") | Some("localhost") | Some("::1"))
}

/// 运行时上下文窗口（对齐 runtimeContextLength）：配置值 ≥2048 原样用；
/// 远程 openai 无配置返回 None（交给服务端），否则兜底 8192。
#[allow(dead_code)]
pub fn runtime_context_length(model: &Value) -> Option<u64> {
    let configured = model_limit_tokens(model);
    if configured >= 2048 {
        return Some(configured);
    }
    if is_remote_openai_endpoint(model) { None } else { Some(8192) }
}

/// 服务端已给出真实生成耗时（usage.generationDurationMs）时一律以服务端为准；
/// 只有完全拿不到耗时时才用本地流式区间兜底（对齐 attachRemoteGenerationDuration）。
fn attach_remote_generation_duration(result: &mut StreamResult, started_at: std::time::Instant) {
    let Some(usage) = result.usage.as_mut() else { return };
    let estimated = usage.get("estimated").and_then(Value::as_bool).unwrap_or(false);
    let has_duration = usage
        .get("generationDurationMs")
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
        .is_some();
    if estimated || has_duration {
        return;
    }
    let duration_ms = started_at.elapsed().as_millis().max(1) as f64;
    let completion = usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
    if let Some(object) = usage.as_object_mut() {
        object.insert("generationDurationMs".into(), json!(duration_ms));
        if completion > 0 {
            object.insert("tokensPerSecond".into(), json!(completion as f64 / (duration_ms / 1000.0)));
        }
    }
}

/// 发起一次流式补全。on_chunk/on_reasoning 每收到一段就回调；
/// on_usage_progress 在流式期间报告实时 usage（实测或估算，对齐 onUsageProgress）；
/// stop_flag 置位时中断读取（调用方据此判定「已停止」）。
pub async fn stream_chat_completion(
    model: &Value,
    messages: &[Value],
    tools: Option<&Value>,
    disable_thinking: bool,
    max_output_tokens: Option<u64>,
    tool_choice: &str,
    stop_flag: Arc<AtomicBool>,
    guidance_flag: Option<&Arc<AtomicBool>>,
    on_chunk: &mut (dyn FnMut(&str) + Send + '_),
    on_reasoning: &mut (dyn FnMut(&str) + Send + '_),
    mut on_usage_progress: &mut (dyn FnMut(Value) + Send + '_),
    on_repetition: &mut (dyn FnMut(&crate::repetition::RepetitionDetection) + Send + '_),
    conversation_id: &str,
) -> Result<StreamResult, String> {
    let base_url = model.get("baseUrl").and_then(Value::as_str).ok_or("模型缺少 baseUrl")?;
    let model_name = model.get("model").and_then(Value::as_str).unwrap_or_default();
    // 请求级分隔符：SSE chunk 日志里标记每次新请求的起点 + 重置 chunk 计数器。
    static CHUNK_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    CHUNK_COUNT.store(0, std::sync::atomic::Ordering::Relaxed);
    {
        let path = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.join("lyra-sse-chunks.log")))
            .unwrap_or_else(|| std::path::PathBuf::from("lyra-sse-chunks.log"));
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = writeln!(f, "\n===== request @ {ts} | msgs={} | tools={} =====", messages.len(), tools.map(|t| t.as_array().map(|a| a.len()).unwrap_or(0)).unwrap_or(0));
        }
    }

    // 序列化前整理（对齐 providerMessages）：system 归并 → tool 序列规范化 →
    // 宿主标记转 Markdown（tool 结果原样保留）。
    let ordered_messages = normalize_system_message_order(messages);
    let stripped_messages = strip_empty_name_tool_calls(&ordered_messages);
    let prepared_messages: Vec<Value> = normalize_tool_message_sequence(&stripped_messages)
        .into_iter()
        .map(|message| {
            if message.get("role").and_then(Value::as_str) == Some("tool") {
                return message;
            }
            let Some(content) = message.get("content").and_then(Value::as_str) else {
                return message;
            };
            let serialized = serialize_host_markup_for_model(content);
            if serialized == content {
                return message;
            }
            let mut updated = message;
            if let Some(object) = updated.as_object_mut() {
                object.insert("content".into(), json!(serialized));
            }
            updated
        })
        .map(|message| {
            // images 键必须折叠进 content parts：OpenAI 兼容服务端只认 content 数组里的
            // image_url 部件，消息顶层的 images 会被静默丢弃——此前 current_task 消息
            // 带着裸 images 键直达请求体，本轮图片附件从未真正到达模型。
            if message.get("role").and_then(Value::as_str) == Some("user")
                && message
                    .get("images")
                    .and_then(Value::as_array)
                    .map(|items| !items.is_empty())
                    .unwrap_or(false)
            {
                return context_message_to_llm(&message);
            }
            message
        })
        .collect();

    let mut body = Map::new();
    body.insert("model".into(), json!(model_name));
    body.insert("stream".into(), json!(true));
    body.insert("stream_options".into(), json!({ "include_usage": true }));
    // llama.cpp server 提示词缓存显式开启（实测默认已开，显式传参锁定行为；
    // 其他 OpenAI 兼容服务端忽略未知字段）。命中与否取决于前缀逐字节一致，
    // 由 chat.rs/agent.rs 的会话级消息账本保证。
    body.insert("cache_prompt".into(), json!(true));
    if let Some(params) = sampling_body_params(model).as_object() {
        for (key, value) in params {
            body.insert(key.clone(), value.clone());
        }
    }
    if let Some(params) = thinking_body_params(model, disable_thinking).as_object() {
        for (key, value) in params {
            body.insert(key.clone(), value.clone());
        }
    }
    if let Some(tokens) = max_output_tokens {
        body.insert("max_tokens".into(), json!(tokens));
    }
    // 工具请求走 compatibleToolRequest：远程 DeepSeek 等不接受 tool_choice 的模型
    // 降级为尾部 user 提醒（对齐 Electron 版 streamChat）。
    if tools.and_then(Value::as_array).map(|items| !items.is_empty()).unwrap_or(false) {
        let tools = tools.unwrap();
        let (request_messages, tool_choice) = compatible_tool_request(model, &prepared_messages, tools, tool_choice);
        body.insert("messages".into(), Value::Array(request_messages));
        body.insert("tools".into(), tools.clone());
        if let Some(choice) = tool_choice {
            body.insert("tool_choice".into(), json!(choice));
        }
    } else {
        body.insert("messages".into(), Value::Array(prepared_messages.clone()));
    }
    // 调试：完整 body（含 messages）写文件，排查前缀缓存命中。
    {
        let body_json = serde_json::to_string_pretty(&Value::Object(body.clone())).unwrap_or_default();
        let path = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.join("lyra-thinking-body.log")))
            .unwrap_or_else(|| std::path::PathBuf::from("lyra-thinking-body.log"));
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = writeln!(f, "\n===== body @ {ts} =====\n{body_json}");
        }
    }


    // no_proxy：对齐 Electron 版 undici fetch（默认不读环境变量代理）。reqwest 默认
    // 读 HTTP_PROXY/ALL_PROXY，本机 Clash 代理无 NO_PROXY 时连 127.0.0.1 也走代理，
    // 请求被丢进代理隧道后无限挂起——UI 永远停在「Agent 已启动」。
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        // 响应头超时：服务端连上后迟迟不回响应头时给出明确错误，而不是无声挂死。
        .read_timeout(std::time::Duration::from_secs(120))
        .no_proxy()
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client.post(chat_url(base_url)).json(&Value::Object(body));
    if let Some(api_key) = model.get("apiKey").and_then(Value::as_str).filter(|key| !key.trim().is_empty()) {
        request = request.bearer_auth(api_key);
    }

    // 服务端 live 状态轮询（对齐 Basalt web 的 topbar 实时数据）：请求发出后每 0.3s
    // 读一次 {base_url}/metrics 的 live 对象，把服务端实时 prompt_tokens / generated /
    // tok_s / prefill 写进 live_slot，流式限频块据此上报——prefill 阶段（首 token 前）
    // 服务端 live.prompt_tokens 就是精确值，不用等流尾 usage chunk。
    let live_slot: Arc<Mutex<LiveSlot>> = Arc::new(Mutex::new(LiveSlot::default()));
    {
        let live_slot = Arc::clone(&live_slot);
        let live_base = base_url.to_string();
        let live_stop = Arc::clone(&stop_flag);
        std::thread::spawn(move || {
            // 直接抄袭 Basalt web：/metrics 的 live（state/tok_s/prefill_tok_s_mean/
            // prompt_tokens/generated）+ /slots 的 slot[0]（prefill_done/reused/
            // state=prefill|decoding/is_processing）。/slots 是 prefill 进度条的
            // 数据源（console-panes.js slotSections：prefill_done / prompt_tokens）。
            let base = live_base.trim().trim_end_matches('/').to_string();
            // baseUrl 常带 /v1 后缀（OpenAI 风格，chat_url 同款处理）；但 /metrics 与
            // /slots 挂在服务根路径上，不剥掉 /v1 会 404 → guard 永远写不进值。
            let base = base.strip_suffix("/v1").unwrap_or(&base).to_string();
            let metrics_url = format!("{base}/metrics");
            let slots_url = format!("{base}/slots");
            let live_client = reqwest::blocking::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(2))
                .timeout(std::time::Duration::from_secs(3))
                .no_proxy()
                .build();
            let Ok(live_client) = live_client else { return };
                        // 全程轮询（对齐 Basalt web slotSections 持续刷新）：prefill 阶段读
            // prefill_done/reused，decoding 阶段读 generated/tok_s；slot 转 idle 即退出。
                                    // 上限必须是「墙钟时限」而不是固定 tick 数：旧值 max_ticks=240 名义上是
            // 250ms×240=60s，但每 tick 除 sleep 还要串两次 HTTP（/metrics + /slots），
            // 实测单 tick 260ms~1s+；xhigh 长思考动辄数分钟，跑到 60s 就把线程耗尽——
            // guard 从此冻结在最后一次采样，限频块仍在每秒上报但分子不再变化，上下文环
            // 于是整段思考期间一动不动，直到轮末 finish_round 用流尾实测值才跳一下。
            // 这正是「思考结束才同步」的成因；Basalt web 之所以实时，就是没有这个预算。
            let live_deadline =
                std::time::Instant::now() + std::time::Duration::from_secs(30 * 60);
            let mut seen_active = false;
                                    while !live_stop.load(Ordering::SeqCst) && std::time::Instant::now() < live_deadline {
                std::thread::sleep(std::time::Duration::from_millis(250));
                // /metrics 的 live
                let Ok(resp) = live_client.get(&metrics_url).send() else { break };
                let Ok(text) = resp.text() else { break };
                let Ok(parsed) = serde_json::from_str::<Value>(&text) else { continue };
                let Some(live) = parsed.get("live") else { continue };
                let state = live.get("state").and_then(Value::as_str).unwrap_or("").to_string();
                let phase = live.get("phase").and_then(Value::as_str).unwrap_or("").to_string();
                let prompt = live.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
                let generated = live.get("generated").and_then(Value::as_u64).unwrap_or(0);
                let tok_s = live.get("tok_s").and_then(Value::as_f64).unwrap_or(0.0);
                let prefill = live.get("prefill_tok_s_mean").and_then(Value::as_f64).unwrap_or(0.0);
                // /slots 的 slot[0]：prefill_done（已读 token）+ reused（前缀命中）
                let (slot_prefill_done, slot_reused, slot_state) = live_client
                    .get(&slots_url)
                    .send()
                    .ok()
                    .and_then(|r| r.text().ok())
                    .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                    .and_then(|arr| arr.get(0).cloned())
                    .map(|s| {
                        (
                            s.get("prefill_done").and_then(Value::as_u64).unwrap_or(0),
                            s.get("reused").and_then(Value::as_u64).unwrap_or(0),
                            s.get("state").and_then(Value::as_str).unwrap_or("").to_string(),
                        )
                    })
                    .unwrap_or((0, 0, String::new()));
                let mut guard = live_slot.lock().unwrap();
                guard.state = state.clone();
                guard.prompt_tokens = prompt;
                guard.generated = generated;
                guard.tok_s = tok_s;
                guard.prefill_tok_s = prefill;
                guard.prefill_done = slot_prefill_done;
                guard.reused = slot_reused;
                guard.phase = phase;
                // slot idle 且本轮已经活跃过 → 流已结束，停线程。没活跃过不能停：
                // 线程 spawn 在 request.send() 之前，第一帧（250ms）请求可能还没
                // 进 slot，此时 idle 是「还没开始」不是「已结束」。
                let active_now = slot_state != "idle"
                    || state == "reading"
                    || state == "generating"
                    || prompt > 0;
                if active_now {
                    seen_active = true;
                } else if seen_active {
                    break;
                }
            }
        });
    }

    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("HTTP {status}：{}", text.chars().take(400).collect::<String>()));
    }

    let started_at = std::time::Instant::now();
    let mut stream = response.bytes_stream();
    use futures_util::StreamExt;
    let mut buffer = String::new();
    let mut result = StreamResult {
        content: String::new(),
        reasoning: String::new(),
        tool_calls: Vec::new(),
        usage: None,
        parse_error: None,
        compaction_required: false,
        truncation_required: false,
        guidance_interrupted: false,
    };
    // index → 已聚合的工具调用（id/name/arguments 分片拼接）。
    let mut tool_slots: Vec<(String, String, String)> = Vec::new();

    // 流式期间实时进度：SSE usage/timings 一到即转实测值上报；
    // 无服务端实测时每秒一次本地估算兑底（对齐 maybeReportStreamEstimate）。
    let mut latest_usage_payload: Option<Value> = None;
    let mut latest_timings_payload: Option<Value> = None;
    let mut last_estimate_at = std::time::Instant::now() - std::time::Duration::from_secs(2);
    // 流式输出 token 实时计数：Basalt 一个 delta chunk = 一个 token（实测
    // completion_tokens / chunk 数 ≈ 1.0），逐 chunk 累加即服务端同口径的精确
    // 计数，不再按字符数估算（estimate_text_tokens 对 CJK/数字严重低估，实测
    // 110 字符 content + 99 字符 reasoning 估 47，实际 139 token）。
    let mut streaming_output_tokens: u64 = 0;
    // 流内重复检测（对齐 createStreamRepetitionGuard）：content/reasoning 双通道。
    // 思考通道带语义循环检测：换词打转对逐字 n-gram 失明，按分段用词重合度判定。
    let mut content_guard = crate::repetition::StreamRepetitionGuard::new("content");
    let mut reasoning_guard = crate::repetition::StreamRepetitionGuard::semantic("reasoning");

    // 会话级服务端基线（跨轮/跨重启）：上一轮流尾实测的 (prompt, cached)。流式期间
    // 用它驱动计数条的缓存命中（前缀几乎不变，上一轮 cached 就是本轮 cached）。
    let baseline_conversation = conversation_id.to_string();
    let server_baseline = crate::llm::server_cache_baseline_for(&baseline_conversation);

    // 流式进度上报：输入/缓存命中只用服务端实测。
    //   · prefill 一发出（第一个 token 之前）：输入 = 上一轮服务端实测 prompt
    //     （cache.json 基线，真实值；上下文计数不允许估算），缓存命中 = 上一轮
    //     基线（前缀不变），输出 = 0；live 第一帧（≤250ms）起即为本轮实测值。
    //   · 生成中：输出 = streaming_output_tokens（1 delta chunk = 1 token，精确），
    //     输入/缓存命中同上 → 计数条全程实时跳动。
    //   · 流尾 usage/timings chunk 到达：本轮服务端实测覆盖 prompt/cached/输出，
    //     精确终值。
    // 闭包不捕获 result/on_usage_progress/latest_server_usage（避免与循环内可变借冲突）。
    let mut latest_server_usage: Option<Value> = None;
    let emit_progress = |output_tokens: u64,
                         prompt: u64,
                         cached: u64,
                         prefill_tok_s: f64,
                         tok_s: f64,
                         prefill_progress: u64,
                         live_cached: bool,
                         on_usage_progress: &mut (dyn FnMut(Value) + Send + '_)| {
        let mut usage = json!({
            "promptTokens": prompt,
            "completionTokens": output_tokens,
            "totalTokens": prompt + output_tokens,
            "estimated": false
        });
        if cached > 0 {
            usage["cachedPromptTokens"] = json!(cached.min(prompt));
        }
        if prefill_tok_s > 0.0 {
            usage["prefillTokensPerSecond"] = json!(prefill_tok_s);
        }
        if tok_s > 0.0 {
            usage["tokensPerSecond"] = json!(tok_s);
        }
        // prefill 进度（0-100）：/slots 的 prefill_done / prompt_tokens。prefill 阶段
        // 计数条显示「预填充 47%」而不是干等（对齐 Basalt web slot 卡的进度条）。
        if prefill_progress > 0 {
            usage["prefillProgress"] = json!(prefill_progress.min(100));
        }
        // 来源标记：cached 来自 live /slots 轮询（slot.reused>0）而非上一轮基线兜底。
        // ContextTracker 只把带标记的帧计入轮内实测兜底（round_cached_seen）。
        if live_cached && cached > 0 {
            usage["_live_cached"] = json!(true);
        }
        // 诊断：每次上报写一行（流式期间计数条数据源追踪）。
        {
            let path = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.join("lyra-usage-progress.log")))
                .unwrap_or_else(|| std::path::PathBuf::from("lyra-usage-progress.log"));
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                let _ = writeln!(f, "{usage}");
            }
        }
        on_usage_progress(usage);
    };

    // prefill/排队空窗：请求已发出但第一个 token 还没到。立即发一次（输入=本轮
    // prompt 实测，缓存命中=上一轮基线 reused——前缀逐字节延续，上轮命中数就是
    // 本轮 prefill 完成的命中数，输出=0）→ 计数条立即有数，不再等首 token。
    // prefill/decode 速率常驻：读 live_slot 当前值（live 线程已启动，prefill_tok_s_mean
    // 在 prefill 一开始就有值），计数条第一帧就带「预填充 X tok/s」。
    {
        let guard = live_slot.lock().unwrap();
        let baseline_reused = server_baseline.map(|(_, _, reused)| reused).unwrap_or(0);
        let cached = if guard.reused > 0 { guard.reused } else { baseline_reused };
        let progress = if guard.prefill_done > 0 && guard.prompt_tokens > 0 {
            (guard.prefill_done * 100 / guard.prompt_tokens).min(100)
        } else {
            0
        };
        emit_progress(
            0,
            if guard.prompt_tokens > 0 { guard.prompt_tokens } else { server_baseline.map(|baseline| baseline.0).unwrap_or(0) },
            cached,
            guard.prefill_tok_s,
            guard.tok_s,
            progress,
            guard.reused > 0,
            &mut on_usage_progress,
        );
    }

    // prefill 阶段 SSE 流不吐 chunk（服务端在算 prompt），while 循环卡在
    // stream.next().await → 限频块永不执行 → 计数条 prefill 期间不更新。
    // 用 select! 包一层：每 0.5s 醒一次读 live_slot 上报（prefill 速率/实时进度），
    // chunk 先到处理 chunk，定时器先到处理限频上报。
    let mut ticker = tokio::time::interval(std::time::Duration::from_millis(500));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // 事件驱动 push：订阅活窗口变化流。前端改窗口时 set_live_context_limit 写入
    // watch 通道，下方 select! 的 limit_rx.changed() 分支立刻被唤醒重算触发。
    let mut limit_rx = live_limit_receiver();
    // 实时压缩/截断中断（用户规则）：只要服务端实测占用（live prompt+generated）
    // 达到活窗口的 85% 立刻打断交回 agent 压缩，超出 100% 立刻打断交回截断。
    // 活窗口事件驱动 push：用户在设置改窗口时前端立即推送，进行中的流经
    // watch 通道立刻被唤醒重算触发——不再钉死在流开始时的快照。
    // 模型自身窗口为 0（整理请求置 0 关闭中断）时保持 0，不让活值复活该中断。
    let mut context_limit_tokens = if model_limit_tokens(model) > 0 {
        effective_context_limit(model)
    } else {
        0
    };
    let mut compaction_required = false;
    let mut truncation_required = false;
    let mut guidance_interrupted = false;
    loop {
        // 用户补充消息打断：agent:guide 置位闩锁后，在每次循环迭代顶部消费。
        // chunk 密集时逐 chunk 响应；prefill 空窗期由 0.5s ticker 驱动迭代，
        // 最迟半秒内打断。打断后由 agent 循环注入补充并原地重发本轮。
        if let Some(flag) = guidance_flag {
            if flag.load(Ordering::SeqCst) {
                guidance_interrupted = true;
                break;
            }
        }
        tokio::select! {
            // 事件驱动 push：前端改窗口时 set_live_context_limit 写入 watch 通道，
            // 本分支立刻被唤醒重算——不等下一个 chunk/tick。rxjs 等价物。
            _ = limit_rx.changed() => {
                let _live = *limit_rx.borrow_and_update();
                let live_limit = effective_context_limit(model);
                if model_limit_tokens(model) > 0 {
                    context_limit_tokens = live_limit;
                    if live_limit > 0 {
                        let guard = live_slot.lock().unwrap();
                        let prompt = guard.prompt_tokens;
                        let reading = guard.phase.contains("reading") || guard.phase.contains("prefill");
                        let output = if reading { 0 } else { guard.generated };
                        if prompt > 0 {
                            match evaluate_context_pressure(prompt + output, live_limit) {
                                ContextPressure::Compact => {
                                    compaction_required = true;
                                    break;
                                }
                                ContextPressure::Truncate => {
                                    truncation_required = true;
                                    break;
                                }
                                ContextPressure::Normal => {}
                            }
                        }
                    }
                }
            }
            chunk = stream.next() => {
                let Some(chunk) = chunk else { break };
                if stop_flag.load(Ordering::SeqCst) {
                    return Ok(result);
                }
                let bytes = chunk.map_err(|error| error.to_string())?;
        buffer.push_str(&String::from_utf8_lossy(&bytes));
        // 按行消费 SSE；残行留在 buffer 等下一块。
        while let Some(position) = buffer.find('\n') {
            let line = buffer[..position].trim_end_matches('\r').to_string();
            buffer.drain(..=position);
            let Some(payload) = line.strip_prefix("data:") else {
                continue;
            };
            let payload = payload.trim();
            if payload.is_empty() {
                continue;
            }
            if payload == "[DONE]" {
                return finish(result, &mut tool_slots, started_at);
            }
            let Ok(parsed) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            // 调试：记录每个请求的前 3 个 chunk + 所有含 reasoning/thinking 的 chunk。
            // CHUNK_COUNT 在函数开头（请求级分隔符处）重置为 0。
            {
                let n = CHUNK_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let has_reasoning = payload.contains("reasoning_content") || payload.contains("\"reasoning\"") || payload.contains("\"thinking\"");
                let is_head = n < 3;
                if is_head || has_reasoning {
                    let path = std::env::current_exe()
                        .ok()
                        .and_then(|exe| exe.parent().map(|p| p.join("lyra-sse-chunks.log")))
                        .unwrap_or_else(|| std::path::PathBuf::from("lyra-sse-chunks.log"));
                    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path).ok();
                    if let Some(f) = file.as_mut() {
                        use std::io::Write;
                        let tag = if is_head { "head" } else if has_reasoning { "reasoning" } else { "tail" };
                        let _ = writeln!(f, "chunk {n} [{tag}]: {}", &payload[..payload.len().min(400)]);
                    }
                }
            }
            if let Some(usage) = parsed.get("usage").filter(|value| value.is_object()) {
                latest_usage_payload = Some(merge_usage_payload(latest_usage_payload.as_ref(), usage));
                if let Some(payload) = latest_usage_payload.as_ref() {
                    let converted = token_usage_from_payload(payload, latest_timings_payload.as_ref());
                    result.usage = Some(converted.clone());
                    // 本轮服务端实测到达：后续流式进度与跨轮基线都用它。
                    latest_server_usage = Some(converted.clone());
                    let cached = converted.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
                    // reused 语义 = 前缀命中 token 数：优先 timings.cache_n，缺省用
                    // usage 的 cached（同源）；绝不能用 prompt-cached——那是 miss 数，
                    // 会把「全未命中」写成「全命中」（57K 冷缓存实测被污染成 57322）。
                    let reused = latest_timings_payload.as_ref()
                        .and_then(|t| t.get("cache_n")).and_then(Value::as_u64)
                        .unwrap_or(cached);
                    crate::llm::note_server_cache_baseline(&baseline_conversation, &converted, reused);
                    on_usage_progress(converted);
                }
            }
            if let Some(timings) = parsed.get("timings").filter(|value| value.is_object()) {
                latest_timings_payload = Some(merge_timings_payload(latest_timings_payload.as_ref(), timings));
                // Basalt 把 timings 与 usage 分开发送（timings 在前一个 chunk、usage 在
                // 最后一个 chunk），且都只在流尾出现。timings 一到就立即上报：prompt_n
                // 与 predicted_per_second 已足够算出输入/输出/解码/预填充速度，不必再等
                // usage chunk 配对——否则 prefill 与整个生成期间计数条都是空的。
                let converted = token_usage_from_payload(
                    latest_usage_payload.as_ref().unwrap_or(&json!({})),
                    latest_timings_payload.as_ref(),
                );
                result.usage = Some(converted.clone());
                latest_server_usage = Some(converted.clone());
                let cached = converted.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
                let reused = latest_timings_payload.as_ref()
                    .and_then(|t| t.get("cache_n")).and_then(Value::as_u64)
                    .unwrap_or(cached);
                crate::llm::note_server_cache_baseline(&baseline_conversation, &converted, reused);
                on_usage_progress(converted);
            }
            let Some(choice) = parsed.get("choices").and_then(Value::as_array).and_then(|items| items.first()) else {
                continue;
            };
            let Some(delta) = choice.get("delta") else {
                continue;
            };
            if let Some(content) = text_field(&delta["content"]) {
                result.content.push_str(&content);
                streaming_output_tokens += 1;
                on_chunk(&content);
                // 重复循环判定：命中即回调通知；warning=疑似继续生成，
                // interrupt=确认截断返回，调用方据此停止。
                // push_isolated：检测器自身 panic 不再拖死流式任务。
                if let Some(detection) =
                    crate::repetition::push_isolated(&mut content_guard, &content)
                {
                    on_repetition(&detection);
                    if detection.level == "interrupt" {
                        return finish(result, &mut tool_slots, started_at);
                    }
                }
            }
            let reasoning = delta
                .get("reasoning_content")
                .and_then(text_field)
                .or_else(|| delta.get("reasoning").and_then(text_field))
                .or_else(|| delta.get("thinking").and_then(text_field));
            if let Some(reasoning) = reasoning {
                result.reasoning.push_str(&reasoning);
                streaming_output_tokens += 1;
                // 调试：确认 on_reasoning 回调是否被触发。
                if result.reasoning.len() <= 80 {
                    let path = std::env::current_exe()
                        .ok()
                        .and_then(|exe| exe.parent().map(|p| p.join("lyra-reasoning-hit.log")))
                        .unwrap_or_else(|| std::path::PathBuf::from("lyra-reasoning-hit.log"));
                    use std::io::Write;
                    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                        let ts = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let _ = writeln!(f, "\n===== reasoning-hit @ {ts} =====\n{}", &result.reasoning);
                    }
                }
                on_reasoning(&reasoning);
                if let Some(detection) =
                    crate::repetition::push_isolated(&mut reasoning_guard, &reasoning)
                {
                    on_repetition(&detection);
                    if detection.level == "interrupt" {
                        return finish(result, &mut tool_slots, started_at);
                    }
                }
            }
            // 限频进度：最多每秒一次，让上下文环与计数条在生成过程中跟随跳动。
            // 放在 content/reasoning/tool_calls 三个分支之后统一处理——思考阶段
            // （只有 reasoning chunk）也要跳计数，不能只挂在 content 分支里。
            // 输入/缓存命中用服务端实测（上一轮基线，或流尾到达后的本轮实测）；
            // 输出用 streaming_output_tokens 逐 chunk 精确计数；没有基线就留空。
            if last_estimate_at.elapsed().as_millis() >= 1000 {
                last_estimate_at = std::time::Instant::now();
                // 服务端 live 实测优先（prefill 阶段就有精确 prompt_tokens + 实时
                // generated/tok_s/prefill），其次流尾 usage，最后上一轮实测基线（真实值）。
                let live = {
                    let guard = live_slot.lock().unwrap();
                    (
                        guard.prompt_tokens,
                        guard.generated,
                        guard.tok_s,
                        guard.prefill_tok_s,
                        guard.prefill_done,
                        guard.reused,
                        guard.phase.clone(),
                    )
                };
                let (prompt, cached, output_tokens, prefill_tok_s, tok_s, prefill_progress, live_cached) = if live.0 > 0 {
                    let progress = if live.4 > 0 && live.0 > 0 { (live.4 * 100 / live.0).min(100) } else { 0 };
                    let cached = if live.5 > 0 { live.5 } else {
                        server_baseline.map(|(_, _, reused)| reused).unwrap_or(0)
                    };
                    // reading 阶段（prefill）输出 0；decoding 阶段实时输出。
                    let reading = live.6.contains("reading") || live.6.contains("prefill");
                    let output = if reading { 0 } else { live.1 };
                    (live.0, cached, output, live.3, live.2, progress, live.5 > 0)
                } else if let Some(usage) = latest_server_usage.as_ref() {
                    // 流尾实测到达：prompt/cached 用实测，prefill/decode 速率读 live_slot
                    // 兜底（常驻，不塞 0）。
                    let guard = live_slot.lock().unwrap();
                    let prefill_s = if guard.prefill_tok_s > 0.0 {
                        guard.prefill_tok_s
                    } else {
                        latest_timings_payload.as_ref()
                            .and_then(|t| t.get("prompt_per_second")).and_then(Value::as_f64).unwrap_or(0.0)
                    };
                    let decode_s = if guard.tok_s > 0.0 {
                        guard.tok_s
                    } else {
                        latest_timings_payload.as_ref()
                            .and_then(|t| t.get("predicted_per_second")).and_then(Value::as_f64).unwrap_or(0.0)
                    };
                    (
                        usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0),
                        usage.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0),
                        streaming_output_tokens,
                        prefill_s,
                        decode_s,
                        0,
                        false,
                    )
                } else {
                    // live 还没填（live 线程 250ms 一帧）：读 live_slot 当前值兜底，
                    // prefill/decode 速率常驻不塞 0。
                    let guard = live_slot.lock().unwrap();
                    let cached = if guard.reused > 0 {
                        guard.reused
                    } else {
                        server_baseline.map(|(_, _, reused)| reused).unwrap_or(0)
                    };
                    (
                        if guard.prompt_tokens > 0 { guard.prompt_tokens } else { server_baseline.map(|baseline| baseline.0).unwrap_or(0) },
                        cached,
                        streaming_output_tokens,
                        guard.prefill_tok_s,
                        guard.tok_s,
                        if guard.prefill_done > 0 && guard.prompt_tokens > 0 {
                            (guard.prefill_done * 100 / guard.prompt_tokens).min(100)
                        } else {
                            0
                        },
                        guard.reused > 0,
                    )
                };
                emit_progress(output_tokens, prompt, cached, prefill_tok_s, tok_s, prefill_progress, live_cached, &mut on_usage_progress);
                // 压缩中断判定与环同源：用刚上报给环的同一分子（prompt + output_tokens），
                // 而不是 live.0 + live.1。环在 reading 阶段把输出记 0，若这里仍加 live.1，
                // 就会出现「环显示 79% 却触发压缩」的口径错位。同一个值、同一个 85% 判断。
                if context_limit_tokens > 0 && live.0 > 0 {
                    match evaluate_context_pressure(prompt + output_tokens, context_limit_tokens) {
                        ContextPressure::Compact => {
                            compaction_required = true;
                            break;
                        }
                        ContextPressure::Truncate => {
                            truncation_required = true;
                            break;
                        }
                        ContextPressure::Normal => {}
                    }
                }
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                streaming_output_tokens += 1;
                for call in calls {
                    let index = call.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    while tool_slots.len() <= index {
                        tool_slots.push((String::new(), String::new(), String::new()));
                    }
                    if let Some(id) = text_field(&call["id"]) {
                        tool_slots[index].0 = id;
                    }
                    if let Some(name) = call["function"].get("name").and_then(text_field) {
                        tool_slots[index].1.push_str(&name);
                    }
                    if let Some(args) = call["function"].get("arguments").and_then(text_field) {
                        tool_slots[index].2.push_str(&args);
                    }
                }
            }
        }
            }
            // 定时器分支：prefill 阶段 SSE 不吐 chunk，每 0.5s 醒一次读 live_slot
            // 上报服务端实时 prefill 速率/进度（限频块内部 1s 节流）。
            _ = ticker.tick() => {
                if last_estimate_at.elapsed().as_millis() >= 1000 {
                    last_estimate_at = std::time::Instant::now();
                    let live = {
                        let guard = live_slot.lock().unwrap();
                        (
                            guard.prompt_tokens,
                            guard.generated,
                            guard.tok_s,
                            guard.prefill_tok_s,
                            guard.prefill_done,
                            guard.reused,
                            guard.phase.clone(),
                        )
                    };
                    if live.0 > 0 {
                        // 抄袭 Basalt web slotSections：reading 阶段显示 prefill 进度/
                        // 速率 + 输出 0；decoding 阶段显示 decode 速率 + 实时输出。
                        // 判定用 live.phase（"reading the prompt"）+ slot state 双保险：
                        // prefill_done 在 prefill 前段是 None（服务端 16K 一批才发），
                        // 但 phase 一开始就是 "reading the prompt"。
                        let reading = live.6.contains("reading") || live.6.contains("prefill");
                        let progress = if live.4 > 0 && live.0 > 0 {
                            (live.4 * 100 / live.0).min(100)
                        } else {
                            0
                        };
                        let cached = if live.5 > 0 { live.5 } else {
                            server_baseline.map(|(_, _, reused)| reused).unwrap_or(0)
                        };
                        // prefill 和 decode 两个速率常驻（对齐 Basalt web slot 卡）：
                        // prefill_tok_s_mean 全程有值，tok_s decoding 后才有。
                        // reading 阶段输出 0，decode 阶段实时输出。
                        let output = if reading { 0 } else { live.1 };
                        emit_progress(
                            output,
                            live.0,
                            cached,
                            live.3,
                            live.2,
                            progress,
                            live.5 > 0,
                            &mut on_usage_progress,
                        );
                        // 压缩中断判定与环同源：用刚上报给环的同一分子（live.0 + output），
                        // reading 阶段 output=0，与环显示保持一致，杜绝「环未到 85% 却触发」。
                        if context_limit_tokens > 0 {
                            match evaluate_context_pressure(live.0 + output, context_limit_tokens) {
                                ContextPressure::Compact => {
                                    compaction_required = true;
                                    break;
                                }
                                ContextPressure::Truncate => {
                                    truncation_required = true;
                                    break;
                                }
                                ContextPressure::Normal => {}
                            }
                        }
                    }
                }
            }
        }
    }
    result.compaction_required = compaction_required;
    result.truncation_required = truncation_required;
    result.guidance_interrupted = guidance_interrupted;
    finish(result, &mut tool_slots, started_at)
}

fn finish(
    mut result: StreamResult,
    tool_slots: &mut Vec<(String, String, String)>,
    started_at: std::time::Instant,
) -> Result<StreamResult, String> {
    // 私有模型输出清理（对齐 stripToolCallMarkup 的 protocol-output 部分）。
    result.content = strip_private_model_output(&result.content);
    // 服务端无耗时时用本地流式区间兜底（对齐 attachRemoteGenerationDuration）。
    attach_remote_generation_duration(&mut result, started_at);
    for (id, name, arguments) in tool_slots.drain(..) {
        if name.is_empty() && arguments.is_empty() {
            continue;
        }
        if name.trim().is_empty() {
            // 模型残缺输出：只吐了 arguments 没吐 function.name。空名调用无法分发
            // （tools.rs 兜底「未知工具」），且会被严格服务端（Basalt）整请求拒绝。丢弃该槽位，
            // 不让空名进入 tool_calls → assistant 消息 → 会话账本。
            result.parse_error = Some(format!(
                "工具调用缺少名称，已丢弃（参数片段：{}）",
                arguments.chars().take(120).collect::<String>()
            ));
            continue;
        }
        let parsed_args = if arguments.trim().is_empty() {
            json!({})
        } else {
            // 修复式解析（对齐 parseToolArgumentsJson）：半引号键/裸键/缺花括号/尾逗号。
            match parse_tool_arguments_json(&arguments) {
                Some(parsed) => parsed,
                None => {
                    // 解析失败：记录错误描述供循环挂纠正消息，参数以 _raw 兜底。
                    result.parse_error = Some(arguments.chars().take(200).collect());
                    json!({ "_raw": arguments })
                }
            }
        };
        result.tool_calls.push(json!({
            "id": if id.is_empty() { format!("call_{}", uuid::Uuid::new_v4()) } else { id },
            "name": name,
            "arguments": parsed_args
        }));
    }
    Ok(result)
}

/// 非流式补全（图片 Prompt 转换等短请求复用同一端点）。
#[allow(dead_code)]
pub async fn complete_once(
    model: &Value,
    messages: &[Value],
    disable_thinking: bool,
    max_output_tokens: Option<u64>,
) -> Result<StreamResult, String> {
    stream_chat_completion(
        model,
        messages,
        None,
        disable_thinking,
        max_output_tokens,
        "auto",
        Arc::new(AtomicBool::new(false)),
        None,
        &mut |_| {},
        &mut |_| {},
        &mut |_| {},
        &mut |_| {},
        "",
    )
    .await
}

/// 全链路追踪日志（调试用）：agent/chat 模式从收到消息到回复的每个关键节点。
/// 写 current_exe 同目录的 lyra-agent-trace.log。
pub fn trace(line: &str) {
    let path = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.join("lyra-agent-trace.log")))
        .unwrap_or_else(|| std::path::PathBuf::from("lyra-agent-trace.log"));
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}

/// 截断字符串用于日志（按字符数，避免 panic 在多字节边界）。
pub fn trace_cut(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect::<String>().replace('\n', "⏎")
}


/// assistant 消息携带的工具调用 id 清单（对齐 toolCallIds）。
fn tool_call_ids(message: &Value) -> Vec<String> {
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return Vec::new();
    }
    message
        .get("tool_calls")
        .and_then(Value::as_array)
        .map(|calls| {
            calls
                .iter()
                .filter_map(|call| call.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 发送前清洗空名工具调用：剔除 assistant 消息中 function.name 为空串或缺失的 tool_call。
/// 历史账本可能残留模型残缺输出造成的空名调用，Basalt 等严格服务端会因此拒绝整个请求。
/// 必须在 normalize_tool_message_sequence 之前执行：被剔除调用的孤儿 tool 结果会被其自动丢弃。
pub fn strip_empty_name_tool_calls(messages: &[Value]) -> Vec<Value> {
    messages
        .iter()
        .map(|message| {
            if message.get("role").and_then(Value::as_str) != Some("assistant") {
                return message.clone();
            }
            let Some(calls) = message.get("tool_calls").and_then(Value::as_array) else {
                return message.clone();
            };
            let is_empty_name = |call: &Value| {
                call.pointer("/function/name")
                    .and_then(Value::as_str)
                    .map(|name| name.trim().is_empty())
                    .unwrap_or(true)
            };
            if !calls.iter().any(|call| is_empty_name(call)) {
                return message.clone();
            }
            let cleaned: Vec<Value> = calls
                .iter()
                .filter(|call| !is_empty_name(call))
                .cloned()
                .collect();
            let mut updated = message.clone();
            if let Some(object) = updated.as_object_mut() {
                if cleaned.is_empty() {
                    object.remove("tool_calls");
                } else {
                    object.insert("tool_calls".into(), Value::Array(cleaned));
                }
            }
            updated
        })
        .collect()
}

/// 工具消息序列规范化（对齐 normalizeToolMessageSequence）：assistant tool_calls 的每个 id
/// 必须紧跟一条对应 tool 结果；并行执行期间插入的引导消息被收集到正确位置，
/// 缺失的结果用显式占位补齐，避免服务端报协议错误。
pub fn normalize_tool_message_sequence(messages: &[Value]) -> Vec<Value> {
    let mut normalized: Vec<Value> = Vec::new();
    let mut consumed: std::collections::HashSet<usize> = std::collections::HashSet::new();
    for index in 0..messages.len() {
        if consumed.contains(&index) {
            continue;
        }
        let message = &messages[index];
        let expected_ids = tool_call_ids(message);
        if expected_ids.is_empty() {
            if message.get("role").and_then(Value::as_str) != Some("tool") {
                normalized.push(message.clone());
            }
            continue;
        }
        normalized.push(message.clone());
        let mut matching: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        for cursor in index + 1..messages.len() {
            let candidate = &messages[cursor];
            if candidate.get("role").and_then(Value::as_str) == Some("assistant") {
                break;
            }
            if candidate.get("role").and_then(Value::as_str) == Some("tool") {
                if let Some(id) = candidate.get("tool_call_id").and_then(Value::as_str) {
                    if expected_ids.iter().any(|expected| expected == id) && !matching.contains_key(id) {
                        matching.insert(id.to_string(), cursor);
                    }
                }
            }
        }
        for id in &expected_ids {
            match matching.get(id) {
                Some(cursor) => {
                    consumed.insert(*cursor);
                    normalized.push(messages[*cursor].clone());
                }
                None => normalized.push(json!({
                    "role": "tool",
                    "tool_call_id": id,
                    "content": "工具调用未产生可用结果：执行被中断、取消或历史裁剪。请重新评估后再决定是否调用。"
                })),
            }
        }
    }
    normalized
}

/// 宿主标记序列化（对齐 serializeHostMarkupForModel）：应用内部 XML 标记在发送前
/// 转成纯 Markdown——Qwen3.6 系拥有 XML 形状的工具协议，app-only 标签不得进 chat template。
pub fn serialize_host_markup_for_model(value: &str) -> String {
    fn host_attribute(attributes: &str, name: &str) -> String {
        let pattern = regex::Regex::new(&format!(r#"(?i)\b{name}\s*=\s*(?:"([^"]*)"|'([^']*)')"#)).unwrap();
        pattern
            .captures(attributes)
            .map(|caps| caps.get(1).or_else(|| caps.get(2)).map(|value| value.as_str().trim().to_string()).unwrap_or_default())
            .unwrap_or_default()
    }
    fn host_section(title: &str, body: &str, details: &[String]) -> String {
        let metadata = details.iter().filter(|item| !item.is_empty()).cloned().collect::<Vec<_>>().join("\n");
        [format!("\n\n## {title}"), metadata, body.trim().to_string()]
            .into_iter()
            .filter(|item| !item.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }
    let mut output = value.to_string();
    // 带属性明细的上下文块。
    let contextual_blocks: [(&str, &str, &[&str]); 7] = [
        ("selected_code", "编辑器选区", &["path", "lines"]),
        ("current_file", "当前文件", &["path"]),
        ("file", "引用文件", &["path"]),
        ("file_reference", "文件引用", &["path", "total_lines"]),
        ("attachment", "附件", &["name"]),
        ("skill", "已启用技能", &["name"]),
        ("post_edit_file", "编辑后复查区间", &["path", "changed_lines", "read_lines"]),
    ];
    for (tag, title, attributes) in contextual_blocks {
        let detail_labels = [
            ("path", "文件"),
            ("lines", "行号"),
            ("total_lines", "总行数"),
            ("name", "名称"),
            ("changed_lines", "修改行"),
            ("read_lines", "读取行"),
        ];
        let pattern = regex::Regex::new(&format!(r"(?is)<{tag}\b([^>]*)>(.*?)</{tag}\s*>" )).unwrap();
        output = pattern
            .replace_all(&output, |caps: &regex::Captures| {
                let attrs = &caps[1];
                let details: Vec<String> = attributes
                    .iter()
                    .filter(|key| detail_labels.iter().any(|(label_key, _)| *label_key == **key))
                    .map(|key| {
                        let value = host_attribute(attrs, key);
                        let label = detail_labels
                            .iter()
                            .find_map(|(label_key, label)| (*label_key == *key).then_some(*label))
                            .unwrap_or(key);
                        format!("{label}：{value}")
                    })
                    .collect();
                host_section(title, &caps[2], &details)
            })
            .to_string();
        let self_closing = regex::Regex::new(&format!(r"(?i)<{tag}\b([^>]*)/\s*>" )).unwrap();
        output = self_closing
            .replace_all(&output, |caps: &regex::Captures| {
                let attrs = &caps[1];
                let details: Vec<String> = attributes
                    .iter()
                    .filter(|key| detail_labels.iter().any(|(label_key, _)| *label_key == **key))
                    .map(|key| {
                        let value = host_attribute(attrs, key);
                        let label = detail_labels
                            .iter()
                            .find_map(|(label_key, label)| (*label_key == *key).then_some(*label))
                            .unwrap_or(key);
                        format!("{label}：{value}")
                    })
                    .collect();
                host_section(title, "", &details)
            })
            .to_string();
    }
    // 无属性的简单块。
    let simple_blocks: [(&str, &str); 25] = [
        ("current_task", "当前任务"),
        ("turn_boundary", "当前任务边界"),
        ("completed_history_input", "已完成历史输入"),
        ("completed_history_result", "已完成历史结果"),
        ("user_guidance", "用户补充"),
        ("user_guidance_history", "历史补充"),
        ("message_attachments", "消息附件"),
        ("task_state", "任务状态"),
        ("interaction_event", "交互事件"),
        ("host_runtime_context", "宿主运行环境"),
        ("live_web_evidence", "实时网页证据"),
        ("web_search_results", "实时搜索结果清单"),
        ("local_resource_index", "本地资料索引"),
        ("grep_history_results", "grep 会话历史命中"),
        ("runtime_model_error", "模型运行错误"),
        ("task_understanding", "任务理解"),
        ("runtime_completion_guard", "任务完成检查"),
        ("runtime_replace_recovery", "精确替换恢复"),
        ("runtime_anchor_context", "选区上下文状态"),
        ("runtime_research_gate", "资料检索约束"),
        ("runtime_web_status", "网页检索状态"),
        ("runtime_history_status", "会话历史检索状态"),
        ("runtime_local_search_status", "本地检索状态"),
        ("tool_runtime_observation", "工具运行观察"),
        ("post_edit_review", "编辑后复查"),
    ];
    for (tag, title) in simple_blocks {
        let pattern = regex::Regex::new(&format!(r"(?is)<{tag}\b[^>]*>(.*?)</{tag}\s*>" )).unwrap();
        output = pattern
            .replace_all(&output, |caps: &regex::Captures| host_section(title, &caps[1], &[]))
            .to_string();
        let leftover = regex::Regex::new(&format!(r"(?i)</?{tag}\b[^>]*>" )).unwrap();
        output = leftover.replace_all(&output, format!("【{title}】")).to_string();
    }
    // 其余 runtime/host_runtime_* 块。regex crate 不支持反向引用 \1（Electron 版 JS
    // regex 支持），改成两段式：先捕获开标签名，再按名字动态拼闭合标签精确替换。
    let generic_open = regex::Regex::new(r"(?is)<((?:runtime|host_runtime)_[a-z0-9_]+)\b[^>]*>(.*?)</(?:runtime|host_runtime)_[a-z0-9_]+\s*>").unwrap();
    output = generic_open
        .replace_all(&output, |caps: &regex::Captures| {
            let tag = &caps[1];
            let close = regex::Regex::new(&format!(r"(?is)</{tag}\s*>" )).unwrap();
            host_section("运行时约束", &close.replace(&caps[2], ""), &[format!("类型：{tag}")])
        })
        .to_string();
    let generic_leftover = regex::Regex::new(r"(?i)</?(?:runtime|host_runtime)_[a-z0-9_]+\b[^>]*>").unwrap();
    output = generic_leftover.replace_all(&output, "").to_string();
    // 收空行 + trim。
    let blank = regex::Regex::new(r"\n{4,}").unwrap();
    blank.replace_all(output.trim(), "\n\n\n").to_string()
}

// ── 会话提示词前缀缓存（对齐 takeConversationPrefix / pinConversationPrefix）──

static CONVERSATION_PREFIXES: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();

fn conversation_prefixes() -> &'static Mutex<HashMap<String, Value>> {
    CONVERSATION_PREFIXES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 读取本会话已冻结的提示词前缀；首轮或已被淘汰时返回 None。
pub fn take_conversation_prefix(ledger_key: &str) -> Option<Value> {
    if ledger_key.is_empty() {
        return None;
    }
    conversation_prefixes().lock().ok()?.get(ledger_key).cloned()
}

/// 把本轮生成的前缀写回会话账本，后续轮次直接复用，不再重算。
pub fn pin_conversation_prefix(ledger_key: &str, prefix: Value) {
    if ledger_key.is_empty() {
        return;
    }
    if let Ok(mut prefixes) = conversation_prefixes().lock() {
        prefixes.insert(ledger_key.to_string(), prefix);
        // 上限 50 个会话，超出淘汰最早插入的。
        while prefixes.len() > 50 {
            if let Some(oldest) = prefixes.keys().next().cloned() {
                prefixes.remove(&oldest);
            } else {
                break;
            }
        }
    }
}

/// 把 ChatContextMessage（role/content/images）转成 OpenAI content parts。
pub fn context_message_to_llm(message: &Value) -> Value {
    let role = message.get("role").and_then(Value::as_str).unwrap_or("user");
    let content = message.get("content").and_then(Value::as_str).unwrap_or_default();
    let images = message.get("images").and_then(Value::as_array);
    if role == "user" && images.map(|items| !items.is_empty()).unwrap_or(false) {
        let mut parts = vec![json!({ "type": "text", "text": content })];
        for image in images.unwrap() {
            if let Some(data) = image.as_str().filter(|value| !value.is_empty()) {
                parts.push(json!({ "type": "image_url", "image_url": { "url": data } }));
            }
        }
        return json!({ "role": role, "content": Value::Array(parts) });
    }
    json!({ "role": role, "content": content })
}
#[cfg(test)]
mod round_usage_tests {
    use super::*;

    // 事故复现（2026-12-27 任务 a53b096b）：第 1 轮流尾终值帧不带缓存字段
    // （Basalt timings 帧无 cache_n），轮内 live 轮询帧明明带着 cached=92,234，
    // 旧实现把任务级 ΣC 加成 0，第二轮计数条把缓存命中显示成了单次值。
    #[test]
    fn missing_cached_field_on_final_frame_does_not_zero_round_sum() {
        let mut tracker = ContextTracker::new();
        let model = json!({});

        // 第 1 轮：live 轮询帧带 cached+来源标记，流尾终值帧缺 cached 字段。
        tracker.reset_round();
        tracker.on_usage_progress(
            json!({"promptTokens": 92865, "cachedPromptTokens": 92234, "completionTokens": 982,
                   "totalTokens": 93847, "estimated": false, "_live_cached": true}),
        );
        tracker.finish_round(
            &model,
            Some(&json!({"promptTokens": 92865, "completionTokens": 1023,
                         "totalTokens": 93888, "estimated": false})),
        );

        // 第 2 轮：展示必须是任务级 Σ。
        tracker.reset_round();
        tracker.on_usage_progress(
            json!({"promptTokens": 93947, "cachedPromptTokens": 93887, "completionTokens": 198,
                   "totalTokens": 94145, "estimated": false}),
        );
        let visible = tracker.visible_usage();
        assert_eq!(visible["promptTokens"], json!(92865 + 93947));
        assert_eq!(visible["cachedPromptTokens"], json!(92234 + 93887));
        assert_eq!(visible["completionTokens"], json!(1023 + 198));
    }

    // 流尾终值帧显式上报 cachedPromptTokens=0，但轮内 live 轮询实测到 92,234 命中
    // （2026-12-27 第二轮事故：94,101 请求 live 帧 cached=93,887、终值帧记 0）——
    // 累加取 max，不能听终值帧的 0。
    #[test]
    fn final_zero_is_overridden_by_live_seen() {
        let mut tracker = ContextTracker::new();
        let model = json!({});

        tracker.reset_round();
        tracker.on_usage_progress(
            json!({"promptTokens": 92865, "cachedPromptTokens": 92234, "completionTokens": 10,
                   "totalTokens": 92875, "estimated": false, "_live_cached": true}),
        );
        tracker.finish_round(
            &model,
            Some(&json!({"promptTokens": 92865, "cachedPromptTokens": 0, "completionTokens": 500,
                         "totalTokens": 93365, "estimated": false})),
        );

        tracker.reset_round();
        tracker.on_usage_progress(
            json!({"promptTokens": 93947, "cachedPromptTokens": 93887, "completionTokens": 10,
                   "totalTokens": 93957, "estimated": false}),
        );
        let visible = tracker.visible_usage();
        assert_eq!(visible["promptTokens"], json!(92865 + 93947));
        assert_eq!(visible["cachedPromptTokens"], json!(92234 + 93887));
    }

    // 真·冷缓存（服务端重启后第一轮）：轮内只有上一轮基线兜底帧（无来源标记，
    // 带旧 reused 92,234），live reused=0，终值帧显式 0 → 累加必须是 0，
    // 不能被基线帧的旧 reused 虚增。
    #[test]
    fn cold_round_accumulates_zero_not_stale_baseline() {
        let mut tracker = ContextTracker::new();
        let model = json!({});

        tracker.reset_round();
        tracker.on_usage_progress(
            json!({"promptTokens": 92865, "cachedPromptTokens": 92234, "completionTokens": 0,
                   "totalTokens": 92865, "estimated": false}),
        );
        tracker.finish_round(
            &model,
            Some(&json!({"promptTokens": 92865, "cachedPromptTokens": 0, "completionTokens": 500,
                         "totalTokens": 93365, "estimated": false})),
        );

        tracker.reset_round();
        tracker.on_usage_progress(
            json!({"promptTokens": 93947, "cachedPromptTokens": 93887, "completionTokens": 10,
                   "totalTokens": 93957, "estimated": false}),
        );
        let visible = tracker.visible_usage();
        // 第 1 轮真冷：ΣC 只含第 2 轮。
        assert_eq!(visible["cachedPromptTokens"], json!(93887));
    }
}
