// OpenAI 兼容 /v1/chat/completions SSE 流式客户端：chat、agent、image 三个模块共用。
// 对齐 Electron 版 models.ts 的 streamChat：delta.content → chunk，
// delta.reasoning_content/reasoning/thinking → reasoning，tool_calls 按 index 聚合，
// stream_options.include_usage 收尾时给出 usage。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Map, Value};

/// 一次流式补全的结果：正文、思考、聚合后的工具调用与用量。
pub struct StreamResult {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<Value>,
    pub usage: Option<Value>,
}

fn text_field(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string).filter(|text| !text.is_empty())
}

/// 按字符估算 Token 量（对齐 Electron 版 estimateTextTokens）：ASCII ÷4 + 非 ASCII ×1，向上取整。
pub fn estimate_text_tokens(value: &str) -> u64 {
    let mut ascii = 0u64;
    let mut other = 0u64;
    for character in value.chars() {
        if (character as u32) <= 127 {
            ascii += 1;
        } else {
            other += 1;
        }
    }
    ((ascii as f64 / 4.0) + other as f64).ceil() as u64
}

/// 估算待发送消息集的 Token 量（对齐 estimateMessagesContextTokens）：正文 + tool_calls 序列化。
pub fn estimate_messages_context_tokens(messages: &[Value]) -> u64 {
    let mut total = 0u64;
    for message in messages {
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
    }
    total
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
    if cached_prompt_tokens > 0.0 {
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

/// 整理输出上限（对齐 contextCompactionOutputLimit）。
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

/// 整理失败后的兑底（对齐 shrinkContextAfterCompactionFailure）：溢出先滑动，否则硬截断。
pub fn shrink_context_after_compaction_failure(
    messages: &mut Vec<Value>,
    model: &Value,
    error_message_text: &str,
) -> (usize, usize) {
    if is_context_window_overflow_error(error_message_text) {
        let limit_tokens = model_limit_tokens(model).max(parse_context_window_tokens(error_message_text));
        if limit_tokens > 0 {
            let slid = slide_context_window_to_budget(messages, (limit_tokens as f64 * 0.5) as u64);
            if slid > 0 {
                return (slid, 0);
            }
        }
    }
    (0, hard_truncate_context_epoch(messages))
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

// ── 请求前上下文瘦身：老轮次工具结果换归档占位符 ─────────────────────────────
// 工具结果是上下文 token 大头且可从磁盘/网络再生；问答正文、任务快照是骨架，全保留。
// 只换 tool 消息的 content（tool_call_id 配对不动），协议始终合法。

fn model_window_marks() -> &'static Mutex<HashMap<String, u64>> {
    static MARKS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    MARKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 工具调用摘要：优先取 path/pattern/command/url/query 之一，缺省序列化截断。
fn tool_call_brief(args: &Value) -> String {
    let detail = ["path", "pattern", "command", "url", "query"]
        .iter()
        .filter_map(|key| args.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .find(|value| !value.is_empty())
        .unwrap_or("");
    let text = if detail.is_empty() {
        serde_json::to_string(args).unwrap_or_default()
    } else {
        detail.to_string()
    };
    text.chars().take(120).collect()
}

/// 把最近 keep_recent_rounds 轮之外的工具结果替换为归档占位符，返回换芯条数。
/// 轮次以「带 tool_calls 的 assistant 消息」为界从尾部倒数；已归档的跳过（幂等）。
/// 网页类结果（search_web/fetch）不好精确重读，额外保留开头摘录当结论线索。
pub fn evict_stale_tool_results(messages: &mut Vec<Value>, keep_recent_rounds: usize) -> usize {
    // tool_call_id → (工具名, 参数摘要)，供占位符指路。
    let mut call_index: HashMap<String, (String, String)> = HashMap::new();
    for message in messages.iter() {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(calls) = message.get("tool_calls").and_then(Value::as_array) else { continue };
        for call in calls {
            let id = call.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            let name = call
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let args = call.get("function").and_then(|f| f.get("arguments")).cloned().unwrap_or(json!({}));
            call_index.insert(id, (name, tool_call_brief(&args)));
        }
    }

    let mut rounds_from_end = 0usize;
    let mut evicted = 0usize;
    for index in (0..messages.len()).rev() {
        let role = messages[index].get("role").and_then(Value::as_str).unwrap_or_default();
        if role == "assistant"
            && messages[index]
                .get("tool_calls")
                .and_then(Value::as_array)
                .map(|items| !items.is_empty())
                .unwrap_or(false)
        {
            rounds_from_end += 1;
            continue;
        }
        if role != "tool" || rounds_from_end <= keep_recent_rounds {
            continue;
        }
        let content = messages[index].get("content").and_then(Value::as_str).unwrap_or_default();
        // 幂等：已换芯的不再处理。
        if content.starts_with("[已归档]") {
            continue;
        }
        let id = messages[index].get("tool_call_id").and_then(Value::as_str).unwrap_or_default().to_string();
        let (name, brief) = call_index
            .remove(&id)
            .unwrap_or_else(|| ("tool".to_string(), String::new()));
        let placeholder = if matches!(name.as_str(), "fetch" | "search_web") {
            let excerpt: String = content.trim().chars().take(300).collect();
            format!("[已归档] {name} {brief}\n结论摘录：{excerpt}\n……（全文已归档；必要时重新调用对应工具获取。）")
        } else {
            format!("[已归档] {name} {brief}\n全文已归档；需要时重新调用对应工具获取。")
        };
        if let Some(object) = messages[index].as_object_mut() {
            object.insert("content".into(), json!(placeholder));
            evicted += 1;
        }
    }
    evicted
}

/// 请求前上下文瘦身统一入口：同会话窗口缩小的「缩窗切换」或估算超 70% 时，
/// 把老轮次工具结果换成归档占位符——问答正文、任务快照、最新思考全保留。
/// 换芯会打断中段前缀缓存（一次 miss），所以只在阈值/切换时批量做，平时不动。
pub fn evict_context_before_request(messages: &mut Vec<Value>, model: &Value, conversation_key: &str) -> usize {
    let limit = model_limit_tokens(model);
    if limit == 0 {
        return 0;
    }
    // 缩窗检测：同会话上次记录的窗口更大 → 本次是切换到了更小的模型。
    let mut shrunk = false;
    if !conversation_key.is_empty() {
        let mut marks = model_window_marks().lock().unwrap();
        match marks.get(conversation_key) {
            Some(previous) if *previous > limit => shrunk = true,
            _ => {}
        }
        marks.insert(conversation_key.to_string(), limit);
    }
    let estimated = estimate_messages_context_tokens(messages);
    if !shrunk && estimated <= limit / 100 * 70 {
        return 0;
    }
    // 缩窗切换时 KV 反正全废，多留一轮原文；常规阈值路径留三轮。
    evict_stale_tool_results(messages, if shrunk { 2 } else { 3 })
}

/// 上下文整理（对齐 compactContextEpoch）：在现有历史尾部追加整理指令，
/// 让服务端前缀缓存全程命中；返回（摘要、usage、归档文本）。
pub async fn compact_context_epoch(
    model: &Value,
    messages: &[Value],
    stop_flag: Arc<AtomicBool>,
) -> Result<(String, Value, String), String> {
    let limit_tokens = model_limit_tokens(model);
    let archive = serialize_context_epoch(messages);
    let target_tokens = context_compaction_output_limit(limit_tokens);
    let mut compact_model = model.clone();
    if let Some(object) = compact_model.as_object_mut() {
        object.insert("thinkingMode".into(), json!("off"));
    }
    let mut request_messages: Vec<Value> = messages.to_vec();
    request_messages.push(json!({
        "role": "user",
        "content": format!(
            "<runtime_context_compaction>请把上方整段当前任务状态整理为一份可独立接续的中文状态摘要（最多 {target_tokens} Token）。必须纳入当前目标、用户补充、任务清单状态、精确路径与行号、已发生的文件改动、有效工具结果、失败原因、硬约束、已作决定及尚未完成的下一步；删去重复推理、寒暄和失效尝试。输出只能包含摘要正文，禁止调用工具、回答用户或补写任务结果。</runtime_context_compaction>"
        )
    }));
    let result = stream_chat_completion(
        &compact_model,
        &request_messages,
        None,
        true,
        Some(target_tokens),
        stop_flag,
        &mut |_| {},
        &mut |_| {},
        &mut |_| {},
        &mut |_| {},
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
    recorded_request_usage: Option<Value>,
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
            recorded_request_usage: None,
            compaction_pending: false,
        }
    }

    /// 每轮开始时重置本轮增量记账基线（对齐 recordedRequestUsage = undefined）。
    pub fn reset_round(&mut self) {
        self.recorded_request_usage = None;
    }

    pub fn visible_usage(&self) -> Value {
        self.ledger.visible()
    }

    /// 整理请求的 usage 直接入账（对齐 recordWebUsage(compacted.usage)，非增量）。
    pub fn record_usage(&mut self, usage: &Value) {
        if !usage.get("estimated").and_then(Value::as_bool).unwrap_or(false) {
            self.ledger.record(usage);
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
    pub fn finish_round(&mut self, model: &Value, final_usage: Option<&Value>) -> Option<Value> {
        let Some(usage) = final_usage else { return self.latest.as_ref().cloned() };
        if !usage.get("estimated").and_then(Value::as_bool).unwrap_or(false) {
            let delta = match &self.recorded_request_usage {
                Some(previous) => usage_delta(usage, previous),
                None => usage.clone(),
            };
            self.ledger.record(&delta);
        }
        let prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let completion = usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        let limit_tokens = model_limit_tokens(model);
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
    pub fn with_limit(&self, mut state: Value, model: &Value) -> Value {
        if let Some(object) = state.as_object_mut() {
            object.insert("limitTokens".into(), json!(model_limit_tokens(model)));
        }
        state
    }
}

// ── 会话级连续上下文账本（对齐 agent.ts conversationLedgers）──
// 命中时直接在上轮完整数组尾部追加，提示词前缀逐字节延续，后端自动前缀缓存全程命中。

const CONVERSATION_LEDGER_LIMIT: usize = 50;

fn conversation_ledger() -> &'static Mutex<HashMap<String, (u64, Vec<Value>)>> {
    static LEDGER: OnceLock<Mutex<HashMap<String, (u64, Vec<Value>)>>> = OnceLock::new();
    LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取出某会话上轮的完整消息数组；不存在时返回 None，调用方回退重建式 prompt。
pub fn take_conversation_ledger(key: &str) -> Option<Vec<Value>> {
    conversation_ledger().lock().unwrap().remove(key).map(|(_, messages)| messages)
}

/// 把本轮消息数组写回会话账本，后续轮次直接复用；超出上限时淘汰最旧条目。
pub fn register_conversation_ledger(key: &str, messages: Vec<Value>) {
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

/// 账本尾部若停在孤立的 tool 结果（上轮被中断），补一条 assistant 占位保证协议合法
/// （对齐 closeDanglingToolTurn）。
pub fn close_dangling_tool_turn(messages: &mut Vec<Value>) {
    if messages.last().and_then(|message| message.get("role")).and_then(Value::as_str) == Some("tool") {
        messages.push(json!({ "role": "assistant", "content": "（上一轮在工具步骤处被停止，该任务已结束，等待新指令。）" }));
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
    stop_flag: Arc<AtomicBool>,
    on_chunk: &mut (dyn FnMut(&str) + Send + '_),
    on_reasoning: &mut (dyn FnMut(&str) + Send + '_),
    on_usage_progress: &mut (dyn FnMut(Value) + Send + '_),
    on_repetition: &mut (dyn FnMut(&'static str) + Send + '_),
) -> Result<StreamResult, String> {
    let base_url = model.get("baseUrl").and_then(Value::as_str).ok_or("模型缺少 baseUrl")?;
    let model_name = model.get("model").and_then(Value::as_str).unwrap_or_default();

    // 序列化前整理（对齐 providerMessages）：system 归并 → tool 序列规范化 →
    // 宿主标记转 Markdown（tool 结果原样保留）。
    let prepared_messages: Vec<Value> = normalize_tool_message_sequence(&normalize_system_message_order(messages))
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
        .collect();

    // 本地估算基线（对齐 estimatedPrompt）：消息正文 + 工具定义序列化。
    // 必须在 prepared_messages 被 move 进 body 之前计算。
    let estimated_prompt = {
        let mut total = 0u64;
        for message in &prepared_messages {
            if let Some(content) = message.get("content").and_then(Value::as_str) {
                total += estimate_text_tokens(content);
            }
        }
        if let Some(tools) = tools {
            total += estimate_text_tokens(&serde_json::to_string(tools).unwrap_or_default());
        }
        total
    };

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
        let (request_messages, tool_choice) = compatible_tool_request(model, &prepared_messages, tools, "auto");
        body.insert("messages".into(), Value::Array(request_messages));
        body.insert("tools".into(), tools.clone());
        if let Some(choice) = tool_choice {
            body.insert("tool_choice".into(), json!(choice));
        }
    } else {
        body.insert("messages".into(), Value::Array(prepared_messages));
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
    };
    // index → 已聚合的工具调用（id/name/arguments 分片拼接）。
    let mut tool_slots: Vec<(String, String, String)> = Vec::new();

    // 流式期间实时进度：SSE usage/timings 一到即转实测值上报；
    // 无服务端实测时每秒一次本地估算兑底（对齐 maybeReportStreamEstimate）。
    let mut latest_usage_payload: Option<Value> = None;
    let mut latest_timings_payload: Option<Value> = None;
    let mut last_estimate_at = std::time::Instant::now() - std::time::Duration::from_secs(2);
    // 流内重复检测（对齐 createStreamRepetitionGuard）：content/reasoning 双通道。
    let mut content_guard = crate::repetition::StreamRepetitionGuard::new("content");
    let mut reasoning_guard = crate::repetition::StreamRepetitionGuard::new("reasoning");

    while let Some(chunk) = stream.next().await {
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
            if let Some(usage) = parsed.get("usage").filter(|value| value.is_object()) {
                latest_usage_payload = Some(merge_usage_payload(latest_usage_payload.as_ref(), usage));
                if let Some(payload) = latest_usage_payload.as_ref() {
                    let converted = token_usage_from_payload(payload, latest_timings_payload.as_ref());
                    result.usage = Some(converted.clone());
                    on_usage_progress(converted);
                }
            }
            if let Some(timings) = parsed.get("timings").filter(|value| value.is_object()) {
                latest_timings_payload = Some(merge_timings_payload(latest_timings_payload.as_ref(), timings));
                if let Some(payload) = latest_usage_payload.as_ref() {
                    let converted = token_usage_from_payload(payload, latest_timings_payload.as_ref());
                    result.usage = Some(converted.clone());
                    on_usage_progress(converted);
                }
            }
            let Some(choice) = parsed.get("choices").and_then(Value::as_array).and_then(|items| items.first()) else {
                continue;
            };
            let Some(delta) = choice.get("delta") else {
                continue;
            };
            if let Some(content) = text_field(&delta["content"]) {
                result.content.push_str(&content);
                on_chunk(&content);
                // 重复循环判定：命中即回调通知并截断返回，调用方据此停止。
                if let Some(detection) = content_guard.push(&content) {
                    on_repetition(detection.channel);
                    return finish(result, &mut tool_slots, started_at);
                }
                // 限频估算进度：最多每秒一次，让上下文环在生成过程中跟随跳动。
                if last_estimate_at.elapsed().as_millis() >= 1000 {
                    last_estimate_at = std::time::Instant::now();
                    let output_tokens =
                        estimate_text_tokens(&result.content) + estimate_text_tokens(&result.reasoning);
                    on_usage_progress(json!({
                        "promptTokens": estimated_prompt,
                        "completionTokens": output_tokens,
                        "totalTokens": estimated_prompt + output_tokens,
                        "estimated": true
                    }));
                }
            }
            let reasoning = delta
                .get("reasoning_content")
                .and_then(text_field)
                .or_else(|| delta.get("reasoning").and_then(text_field))
                .or_else(|| delta.get("thinking").and_then(text_field));
            if let Some(reasoning) = reasoning {
                result.reasoning.push_str(&reasoning);
                on_reasoning(&reasoning);
                if let Some(detection) = reasoning_guard.push(&reasoning) {
                    on_repetition(detection.channel);
                    return finish(result, &mut tool_slots, started_at);
                }
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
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
        let parsed_args = if arguments.trim().is_empty() {
            json!({})
        } else {
            // 修复式解析（对齐 parseToolArgumentsJson）：半引号键/裸键/缺花括号/尾逗号。
            parse_tool_arguments_json(&arguments).unwrap_or_else(|| json!({ "_raw": arguments }))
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
        Arc::new(AtomicBool::new(false)),
        &mut |_| {},
        &mut |_| {},
        &mut |_| {},
        &mut |_| {},
    )
    .await
}

/// 抽样估算 token（对齐 estimateTextTokensSampled）：几 MB 文本按 stride 采样外推，
/// 误差不到 0.1%，避免全量逐字符迭代的数十毫秒开销。
pub fn estimate_text_tokens_sampled(value: &str) -> u64 {
    const STRIDE: usize = 4096;
    const WINDOW: usize = 256;
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= STRIDE * 2 {
        return estimate_text_tokens(value);
    }
    let mut ascii = 0u64;
    let mut other = 0u64;
    let mut sampled = 0usize;
    let mut start = 0usize;
    while start + WINDOW <= chars.len() {
        for ch in &chars[start..start + WINDOW] {
            if *ch as u32 <= 127 {
                ascii += 1;
            } else {
                other += 1;
            }
        }
        sampled += WINDOW;
        start += STRIDE;
    }
    if sampled == 0 {
        return estimate_text_tokens(value);
    }
    let total = chars.len() as f64;
    let per_sample = ascii as f64 / 4.0 + other as f64;
    ((per_sample * total) / sampled as f64).ceil() as u64
}

/// 旧思考瘦身（对齐 stripOldReasoning）：只保留最新一条 reasoning_content 全文，
/// 更早的思考换占位符。不能直接删字段：部分服务端要求 assistant 消息带 reasoning_content。
pub const REASONING_DISCARDED_PLACEHOLDER: &str = "（前轮思考已省略）";

pub fn strip_old_reasoning(messages: &mut [Value]) -> usize {
    let last_assistant = messages.iter().rposition(|message| message.get("role").and_then(Value::as_str) == Some("assistant"));
    let mut stripped = 0usize;
    for (index, message) in messages.iter_mut().enumerate() {
        if message.get("role").and_then(Value::as_str) == Some("assistant")
            && message.get("reasoning_content").and_then(Value::as_str).is_some()
            && last_assistant != Some(index)
        {
            if let Some(object) = message.as_object_mut() {
                object.insert("reasoning_content".into(), json!(REASONING_DISCARDED_PLACEHOLDER));
                stripped += 1;
            }
        }
    }
    stripped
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