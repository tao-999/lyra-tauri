// 流式输出重复检测（对齐 Electron 版 stream-repetition-guard.ts）：
// 每积累 64 个 token 采样一次，在最近 1000 token 窗口内统计 16-gram 重复率；
// 长序列循环或短周期循环成立即判定为死循环，由调用方打断生成。

/// 一次重复判定的详情（供状态事件展示）。
pub struct RepetitionDetection {
    pub channel: &'static str,
    pub sampled_tokens: usize,
    pub ngram_size: usize,
    pub duplicate_ratio: f64,
    pub repeated_coverage: f64,
}

/// CJK 单字 token 判定：汉字（含扩展 A）、假名、韩文、兼容区。
fn is_cjk(ch: char) -> bool {
    matches!(ch,
        '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{f900}'..='\u{faff}'
            | '\u{3040}'..='\u{30ff}'
            | '\u{ac00}'..='\u{d7af}'
    )
}

/// 分词（对齐 tokenizeRepetitionSample）：小写化后，CJK 单字、字母数字下划线连续段、
/// 其余非空白单字符各成一个 token。
fn tokenize(text: &str) -> Vec<String> {
    let lowered = text.to_lowercase();
    let chars: Vec<char> = lowered.chars().collect();
    let mut tokens: Vec<String> = Vec::new();
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if is_cjk(ch) {
            tokens.push(ch.to_string());
            index += 1;
            continue;
        }
        if ch.is_alphanumeric() || ch == '_' {
            let mut word = String::new();
            while index < chars.len() && (chars[index].is_alphanumeric() || chars[index] == '_') {
                word.push(chars[index]);
                index += 1;
            }
            tokens.push(word);
            continue;
        }
        if !ch.is_whitespace() {
            tokens.push(ch.to_string());
        }
        index += 1;
    }
    tokens
}

pub struct StreamRepetitionGuard {
    channel: &'static str,
    window_tokens: usize,
    minimum_tokens: usize,
    sample_every_tokens: usize,
    ngram_size: usize,
    text: String,
    tokens_since_sample: usize,
    detected: bool,
}

impl StreamRepetitionGuard {
    pub fn new(channel: &'static str) -> Self {
        let window_tokens = 1000.max(256);
        Self {
            channel,
            window_tokens,
            minimum_tokens: window_tokens.min(600.max(256)),
            sample_every_tokens: 64,
            ngram_size: 16,
            text: String::new(),
            tokens_since_sample: 0,
            detected: false,
        }
    }

    /// 推入一段流式文本；返回 Some 表示判定为重复循环（只报一次）。
    pub fn push(&mut self, chunk: &str) -> Option<RepetitionDetection> {
        if self.detected || chunk.is_empty() {
            return None;
        }
        self.text.push_str(chunk);
        if self.text.len() > 32_000 {
            // 截点必须落在 UTF-8 字符边界：中文一字 3 字节，按裸字节切会
            // panic（is_char_boundary 断言，repetition.rs:90 闪退实锤），
            // 往前退到最近的边界。
            let mut cut = self.text.len() - 32_000;
            while cut > 0 && !self.text.is_char_boundary(cut) {
                cut -= 1;
            }
            self.text.drain(..cut);
        }
        self.tokens_since_sample += tokenize(chunk).len();
        if self.tokens_since_sample < self.sample_every_tokens {
            return None;
        }
        self.tokens_since_sample = 0;

        let all_tokens = tokenize(&self.text);
        if all_tokens.len() < self.minimum_tokens {
            return None;
        }
        let start = all_tokens.len().saturating_sub(self.window_tokens);
        let tokens = &all_tokens[start..];
        let total_ngrams = tokens.len().saturating_sub(self.ngram_size.saturating_sub(1));
        if total_ngrams == 0 {
            return None;
        }

        // n-gram → 出现位置清单。
        let mut occurrences: std::collections::HashMap<String, Vec<usize>> = std::collections::HashMap::new();
        for index in 0..total_ngrams {
            let key = tokens[index..index + self.ngram_size].join("\u{1}");
            occurrences.entry(key).or_default().push(index);
        }

        let mut covered = vec![0u8; tokens.len()];
        let mut duplicate_ngrams = 0usize;
        let mut repeated_kinds = 0usize;
        let mut maximum_frequency = 0usize;
        for positions in occurrences.values() {
            maximum_frequency = maximum_frequency.max(positions.len());
            if positions.len() < 2 {
                continue;
            }
            repeated_kinds += 1;
            duplicate_ngrams += positions.len() - 1;
            for position in positions {
                let end = (tokens.len()).min(*position + self.ngram_size);
                for cursor in *position..end {
                    covered[cursor] = 1;
                }
            }
        }

        let duplicate_ratio = duplicate_ngrams as f64 / total_ngrams as f64;
        let repeated_coverage = covered.iter().map(|&v| v as usize).sum::<usize>() as f64 / tokens.len() as f64;
        let unique_ratio = occurrences.len() as f64 / total_ngrams as f64;
        let long_sequence_loop = repeated_kinds >= 12 && duplicate_ratio >= 0.38 && repeated_coverage >= 0.72;
        let short_cycle_loop = maximum_frequency >= 8 && unique_ratio <= 0.22 && repeated_coverage >= 0.82;
        if !long_sequence_loop && !short_cycle_loop {
            return None;
        }

        self.detected = true;
        Some(RepetitionDetection {
            channel: self.channel,
            sampled_tokens: tokens.len(),
            ngram_size: self.ngram_size,
            duplicate_ratio,
            repeated_coverage,
        })
    }
}

/// 隔离调用入口：检测器自身若有 bug 而 panic，只算"漏检一次"，
/// 不得连带拖死整个 agent 流式任务（1.2.2 的闪退正是它炸在任务内）。
/// panic 仍由全局 hook 记录（lyra-panic.log），轮次照常继续。
pub fn push_isolated(
    guard: &mut StreamRepetitionGuard,
    chunk: &str
) -> Option<RepetitionDetection> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| guard.push(chunk))).unwrap_or(None)
}