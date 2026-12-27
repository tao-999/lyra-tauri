// 流式循环检测器（挂在 LLM token 流上，增量计算，无额外模型调用）：
//
// ① 周期检测（A 类：逐字循环，优先级最高）——最近 512 token 窗口内搜索
//    8~128 token 的重复周期：相邻周期连续相同 2 次 → 疑似（warning，上报
//    观察不打断）；连续相同 3 次 → 确认（interrupt，截断）。窗口内任意
//    位置搜索，不要求对齐到流尾。
// ② 语义重合检测（B 类：换词打转）——逐字 n-gram 对「每轮换个说法重写同
//    一段权衡」失明（实测 16k token 的 reconsider 循环 16-gram 重复率峰值
//    仅 18%，阈值 38%）。把思考切成 1200 字符一段（空白处切段、整体分词，
//    避免 chunk 边界把词切成碎片污染词集），提取内容词（英文 ≥4 字符非停
//    用词 + CJK 段内出现 ≥2 次的连字双词组），最新段与最近 10 段内距离
//    ≥2 的旧段算 Jaccard 与有向包含度——死循环的远隔片段在讨论同一件事，
//    两项指标同时飙升（实测循环 Jaccard 峰值 0.754 vs 正常思考 ≤0.465）。
//    确认 = J≥0.50 且包含度 ≥0.65；疑似 = J≥0.45（详见常量区校准注释）。
//    只挂思考通道：内容通道的长篇创作（同一场景反复描写）会误报。
// ③ n-gram 检测（既有）——1000 token 窗口 16-gram 重复率/覆盖率，长序列
//    循环与短周期循环成立即确认（interrupt）。
//
// 级别语义：warning = 疑似循环，状态栏提示、生成继续；interrupt = 确认循
// 环，截断本次生成（调用方 return finish，SSE 流随函数返回被 drop，连接关
// 闭即服务端收到取消）。
//
// C 类（多个思考方向反复横跳）暂无独立检测器：方向切换的用词重合度介于
// A/B 之间，由 ② 的 warning 档兜底观察。

use std::collections::{HashMap, HashSet, VecDeque};

/// 一次循环判定的详情（供状态事件展示）。
pub struct RepetitionDetection {
    pub channel: &'static str,
    /// "repetition" = 周期/n-gram 逐字循环；"semantic" = 分段用词重合（换词循环）。
    pub kind: &'static str,
    /// "warning" = 疑似（观察不打断）；"interrupt" = 确认（截断生成）。
    pub level: &'static str,
    pub sampled_tokens: usize,
    pub ngram_size: usize,
    pub duplicate_ratio: f64,
    pub repeated_coverage: f64,
    /// 周期检测命中的周期长度（token 数）；非周期命中为 0。
    pub period_tokens: usize,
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

// ── 周期检测常量（A 类逐字循环）──
/// 滑动窗口：最近 512 token（spec 建议值）。
const PERIOD_WINDOW_TOKENS: usize = 512;
/// 周期确认档下限 64（原 8；2026-12-27 双通道上调）：Markdown 表格的
/// `|---|---|` 分隔线对任意偶数位移都「相等」，floor 8 下实测被当成
/// 「周期 8 连续 3 次」连拦两轮正文（含表格回复各 ~100 token 在第 96 token
/// 被斩）；思考通道同样会吐 md 表格，同抬。确认需窗口 ≥3×floor=192 token
/// 的真周期：表格区（分隔线+数行 <192 token）静默；真·死循环形态是
/// 「片段重复几百个」（用户口径），~192 token（约 2 秒解码）内照抓。
/// 语义层（换词循环）不受影响。
const PERIOD_MIN: usize = 64;
const PERIOD_MAX: usize = 128;
/// 2 周期疑似档只看中短周期：更长周期的「恰好两连同」多为巧合。
/// 下界跟确认档对齐（64）：低于确认下限的短周期两连（表格分隔线等）不报
/// 疑似，免得状态栏常亮假警报。
const PERIOD_WARN_MIN: usize = 64;
const PERIOD_WARN_MAX: usize = 64;
/// 检查频率：每积累 32 个新 token 一次（SSE 分块约 10~50 token，32 为实用粒度）。
const PERIOD_CHECK_EVERY: usize = 32;
/// 近期原文缓冲：512 token ≈ 2~3k 字符（英文），留一倍余量。
const PERIOD_RECENT_CHARS: usize = 6000;

// ── 语义重合检测常量（B 类换词循环）──
/// 分段目标字符数（≈300 英文 token）：按原始文本缓冲、在空白处切段后整体
/// 分词——逐 chunk 分词会把边界词切成碎片（final|ize），碎片污染内容词集、
/// Jaccard 被拉低到阈值以下，实测漏检。
const SEMANTIC_SEGMENT_CHARS: usize = 1200;
/// deque 保留 24 段：真死循环的远隔重合对可能相距十几段（实测 (11,24)），
/// 窗口太窄会把远距对挤出 deque 导致漏检。
const SEMANTIC_MAX_SEGMENTS: usize = 24;
/// 首比较推迟到第 8 段（9600 字符 ≈ 2.4k token）：Qwen 轮内自我辩论
/// （左右脑互博）典型 4~5 段就收束出结论，推迟首比较让它根本没机会被比；
/// 真死循环（5k+ token 持续打转）必然越过 8 段，照样被抓。
/// 生产校准（会话 6ed72069）：被误拦的 21 个轮次全部 4~5 段（J 0.44~0.70），
/// 完成轮 b04/b10 J 峰 0.500/0.385——8 段 + 下述阈值下全部静默。
const SEMANTIC_MIN_SEGMENTS: usize = 8;
/// 最小比较距离：新段与旧段至少相隔 8 段（≈9.6k 字符 ≈ 2.4k token）才算数。
/// 自我辩论的重复是局部的（相邻几段内翻覆同几个段落，实测用户确认不该拦的
/// paste1551 最大段对距离 7）；真死循环跨越整个推理重复（远隔段也高重合，
/// 实测真循环有 (11,24) 距离 13、J=0.667/C=0.897 的远距对）。距离门槛放行
/// 局部翻覆、只抓跨全篇的真循环——「区间太小的循环不是真死循环」。
const SEMANTIC_MIN_DISTANCE: usize = 8;
/// 阈值经生产样本校准：真循环可观察段对 (8,11) J=0.533/C=0.727 → 确认线
/// 取其下（J≥0.52 且 C≥0.70），真循环 ~3.3k token 即被确认；自我辩论
/// 完成轮 J 峰 0.500 在线下静默。疑似 = J≥0.45 单条件（只报状态不打断）。
const SEMANTIC_WARN_THRESHOLD: f64 = 0.45;
const SEMANTIC_JACCARD_THRESHOLD: f64 = 0.52;
const SEMANTIC_CONTAINMENT_THRESHOLD: f64 = 0.70;

const EN_STOPWORDS: &[&str] = &[
    "the", "a", "an", "to", "of", "and", "or", "is", "are", "was", "were", "be", "been", "being",
    "it", "its", "this", "that", "these", "those", "i", "me", "my", "we", "our", "you", "your",
    "he", "she", "his", "her", "him", "them", "they", "their", "there", "here", "what", "when",
    "where", "which", "who", "whom", "shall", "should", "could", "would", "may", "might", "must",
    "not", "no", "yes", "ok", "so", "if", "then", "than", "let", "lets", "actually", "hmm",
    "wait", "okay", "now", "just", "very", "really", "about", "into", "over", "under", "for",
    "with", "from", "at", "by", "on", "in", "as",
];

/// 分段内容词：英文 ≥4 字符非停用词 + 段内出现 ≥2 次的 CJK 连字双词组。
/// 双词组的「≥2 次」过滤掉一次性叙述用字，只留反复出现的 deliberation 词组。
fn segment_content_words(tokens: &[String]) -> HashSet<String> {
    let mut out: HashSet<String> = HashSet::new();
    for token in tokens {
        if token.len() >= 4
            && token.chars().all(|c| c.is_ascii_alphabetic())
            && !EN_STOPWORDS.contains(&token.as_str())
        {
            out.insert(token.clone());
        }
    }
    let mut bigram_counts: HashMap<String, usize> = HashMap::new();
    let mut prev_cjk: Option<String> = None;
    for token in tokens {
        let mut chars = token.chars();
        if let (Some(first), None) = (chars.next(), chars.next()) {
            if is_cjk(first) {
                if let Some(prev) = prev_cjk.as_ref() {
                    *bigram_counts.entry(format!("{prev}{first}")).or_default() += 1;
                }
                prev_cjk = Some(first.to_string());
                continue;
            }
        }
        prev_cjk = None;
    }
    for (bigram, count) in bigram_counts {
        if count >= 2 {
            out.insert(bigram);
        }
    }
    out
}

/// 从原文缓冲切出一段：目标 2400 字符，切点退到字符边界；落在英文词中间
/// （两侧都是字母）再退到最近空白，避免词被切断——CJK 按字分词，字符
/// 边界切段不切词。缓冲不足或退无可退时返回 None。
fn cut_segment_buffer(buffer: &mut String) -> Option<String> {
    if buffer.len() < SEMANTIC_SEGMENT_CHARS {
        return None;
    }
    let mut cut = SEMANTIC_SEGMENT_CHARS;
    while cut > 0 && !buffer.is_char_boundary(cut) {
        cut -= 1;
    }
    let mid_word = cut > 0
        && buffer[..cut].chars().last().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
        && buffer[cut..].chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false);
    if mid_word {
        while cut > 0 && !buffer.as_bytes()[cut - 1].is_ascii_whitespace() {
            cut -= 1;
        }
        if cut == 0 {
            return None;
        }
    }
    Some(buffer.drain(..cut).collect())
}

pub struct StreamRepetitionGuard {
    channel: &'static str,
    window_tokens: usize,
    minimum_tokens: usize,
    sample_every_tokens: usize,
    ngram_size: usize,
    /// 语义检测开关（只挂思考通道；内容通道长篇创作会误报）。
    semantic_enabled: bool,
    /// 累计 token 数（状态展示与收尾提示用）。
    total_tokens: usize,
    /// 近期原文缓冲（周期检测用，只留尾部 6000 字符）。
    recent_text: String,
    /// 未成段的原始文本缓冲（语义检测用，攒够 2400 字符切段）。
    seg_text: String,
    /// 已完成的分段内容词集合（最多保留 10 段）。
    segments: VecDeque<HashSet<String>>,
    text: String,
    tokens_since_sample: usize,
    tokens_since_period: usize,
    /// 疑似（warning）每流只报一次。
    warned: bool,
    /// 确认（interrupt）后终止，后续 push 一律静默。
    detected: bool,
}

impl StreamRepetitionGuard {
    pub fn new(channel: &'static str) -> Self {
        Self::with_semantic(channel, false)
    }

    /// 思考通道守卫：周期 + 语义重合 + n-gram 三层检测全开。
    pub fn semantic(channel: &'static str) -> Self {
        Self::with_semantic(channel, true)
    }

    fn with_semantic(channel: &'static str, semantic_enabled: bool) -> Self {
        let window_tokens = 1000.max(256);
        Self {
            channel,
            window_tokens,
            minimum_tokens: window_tokens.min(600.max(256)),
            sample_every_tokens: 64,
            ngram_size: 16,
            semantic_enabled,
            total_tokens: 0,
            recent_text: String::new(),
            seg_text: String::new(),
            segments: VecDeque::new(),
            text: String::new(),
            tokens_since_sample: 0,
            tokens_since_period: 0,
            warned: false,
            detected: false,
        }
    }

    /// 周期检测：最近 512 token 窗口内搜索重复周期（任意位置，不要求对齐流尾）。
    /// 返回 (周期长度, 连续相同周期个数)：3 = 确认循环；2 = 疑似。
    fn check_periods(&self) -> Option<(usize, usize)> {
        let tokens = tokenize(&self.recent_text);
        let len = tokens.len();
        let window_start = len.saturating_sub(PERIOD_WINDOW_TOKENS);
        let window = &tokens[window_start..];
        let window_len = window.len();
        // 从长周期往短扫，先命中先报（长周期命中信息量更大）。
        for period in (PERIOD_MIN..=PERIOD_MAX).rev() {
            if window_len < period * 3 {
                continue;
            }
            let mut run = 1usize;
            for start in 0..=window_len - period * 2 {
                if &window[start..start + period] == &window[start + period..start + period * 2] {
                    run += 1;
                    if run >= 3 {
                        return Some((period, 3));
                    }
                } else {
                    run = 1;
                }
            }
        }
        // 2 周期疑似：周期 ≥64（与确认档同下限）出现两连相同即报疑似。
        for period in (PERIOD_WARN_MIN..=PERIOD_WARN_MAX).rev() {
            if window_len < period * 2 {
                continue;
            }
            for start in 0..=window_len - period * 2 {
                if &window[start..start + period] == &window[start + period..start + period * 2] {
                    return Some((period, 2));
                }
            }
        }
        None
    }

    /// 推入一段流式文本。返回 Some：warning = 疑似（继续生成），
    /// interrupt = 确认（调用方截断）。interrupt 后不再报任何东西。
    pub fn push(&mut self, chunk: &str) -> Option<RepetitionDetection> {
        if self.detected || chunk.is_empty() {
            return None;
        }
        // 三个缓冲先统一吃进本 chunk（任何提前 return 都不丢数据）。
        self.text.push_str(chunk);
        if self.text.len() > 32_000 {
            // 截点必须落在 UTF-8 字符边界：中文一字 3 字节，按裸字节切会
            // panic（is_char_boundary 断言，repetition.rs:90 闪退实锤）。
            let mut cut = self.text.len() - 32_000;
            while cut > 0 && !self.text.is_char_boundary(cut) {
                cut -= 1;
        }
            self.text.drain(..cut);
        }
        self.recent_text.push_str(chunk);
        if self.recent_text.len() > PERIOD_RECENT_CHARS {
            let mut cut = self.recent_text.len() - PERIOD_RECENT_CHARS;
            while cut > 0 && !self.recent_text.is_char_boundary(cut) {
                cut -= 1;
            }
            self.recent_text.drain(..cut);
        }
        let chunk_tokens = tokenize(chunk);
        self.tokens_since_sample += chunk_tokens.len();
        self.total_tokens += chunk_tokens.len();
        if self.semantic_enabled {
            self.seg_text.push_str(chunk);
        }

        // ① 周期检测（A 类逐字循环，两档：疑似/确认）。
        self.tokens_since_period += chunk_tokens.len();
        if self.tokens_since_period >= PERIOD_CHECK_EVERY {
            self.tokens_since_period = 0;
            if let Some((period, matches)) = self.check_periods() {
                if matches >= 3 {
                    self.detected = true;
                    return Some(RepetitionDetection {
                        channel: self.channel,
                        kind: "repetition",
                        level: "interrupt",
                        sampled_tokens: self.total_tokens,
                        ngram_size: 0,
                        duplicate_ratio: 0.0,
                        repeated_coverage: 0.0,
                        period_tokens: period,
                    });
                }
                if !self.warned && period >= PERIOD_WARN_MIN {
                    self.warned = true;
                    return Some(RepetitionDetection {
                        channel: self.channel,
                        kind: "repetition",
                        level: "warning",
                        sampled_tokens: self.total_tokens,
                        ngram_size: 0,
                        duplicate_ratio: 0.0,
                        repeated_coverage: 0.0,
                        period_tokens: period,
                    });
                }
            }
        }

        // ② 语义重合检测（B 类换词循环）：攒段 → 最新段与距离 ≥2 的旧段算 Jaccard。
        if self.semantic_enabled {
            while let Some(part) = cut_segment_buffer(&mut self.seg_text) {
                let words = segment_content_words(&tokenize(&part));
                let old_count = self.segments.len();
                let mut signal: Option<RepetitionDetection> = None;
                if words.len() >= 8 && old_count + 1 >= SEMANTIC_MIN_SEGMENTS {
                    let mut best_overlap = 0.0f64;
                    let mut best_containment = 0.0f64;
                    // 距离 ≥ SEMANTIC_MIN_DISTANCE：只与相隔 ≥8 段的旧段比较——
                    // 局部翻覆（自我辩论）放行，跨全篇的重复（真死循环）才抓。
                    for index in 0..old_count.saturating_sub(SEMANTIC_MIN_DISTANCE - 1) {
                        let prev = &self.segments[index];
                        if prev.len() < 8 {
                            continue;
                        }
                        let intersection = words.iter().filter(|word| prev.contains(*word)).count() as f64;
                        let union = words.len() as f64 + prev.len() as f64 - intersection;
                        if union > 0.0 {
                            let jaccard = intersection / union;
                            if jaccard > best_overlap {
                                best_overlap = jaccard;
                                // 有向包含度：新段词汇集合被旧段覆盖的比例。
                                best_containment =
                                    intersection / (words.len() as f64).min(prev.len() as f64);
                            }
                        }
                    }
                    if best_overlap >= SEMANTIC_JACCARD_THRESHOLD
                        && best_containment >= SEMANTIC_CONTAINMENT_THRESHOLD
                    {
                        self.detected = true;
                        signal = Some(RepetitionDetection {
                            channel: self.channel,
                            kind: "semantic",
                            level: "interrupt",
                            sampled_tokens: self.total_tokens,
                            ngram_size: 0,
                            duplicate_ratio: best_overlap,
                            repeated_coverage: best_containment,
                            period_tokens: 0,
                        });
                    } else if !self.warned && best_overlap >= SEMANTIC_WARN_THRESHOLD {
                        self.warned = true;
                        signal = Some(RepetitionDetection {
                            channel: self.channel,
                            kind: "semantic",
                            level: "warning",
                            sampled_tokens: self.total_tokens,
                            ngram_size: 0,
                            duplicate_ratio: best_overlap,
                            repeated_coverage: best_containment,
                            period_tokens: 0,
                        });
                    }
                }
                self.segments.push_back(words);
                while self.segments.len() > SEMANTIC_MAX_SEGMENTS {
                    self.segments.pop_front();
                }
                if signal.is_some() {
                    return signal;
                }
            }
        }

        // ③ n-gram 检测（既有逻辑）：每 64 token 采样，1000 token 窗口。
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
        let mut occurrences: HashMap<String, Vec<usize>> = HashMap::new();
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
        let repeated_coverage =
            covered.iter().map(|&v| v as usize).sum::<usize>() as f64 / tokens.len() as f64;
        let unique_ratio = occurrences.len() as f64 / total_ngrams as f64;
        let long_sequence_loop =
            repeated_kinds >= 12 && duplicate_ratio >= 0.38 && repeated_coverage >= 0.72;
        let short_cycle_loop =
            maximum_frequency >= 8 && unique_ratio <= 0.22 && repeated_coverage >= 0.82;
        if !long_sequence_loop && !short_cycle_loop {
            return None;
        }

        self.detected = true;
        Some(RepetitionDetection {
            channel: self.channel,
            kind: "repetition",
            level: "interrupt",
            sampled_tokens: tokens.len(),
            ngram_size: self.ngram_size,
            duplicate_ratio,
            repeated_coverage,
            period_tokens: 0,
        })
    }
}

/// 隔离调用入口：检测器自身若有 bug 而 panic，只算"漏检一次"，
/// 不得连带拖死整个 agent 流式任务（1.2.2 的闪退正是它炸在任务内）。
/// panic 仍由全局 hook 记录（lyra-panic.log），轮次照常继续。
pub fn push_isolated(
    guard: &mut StreamRepetitionGuard,
    chunk: &str,
) -> Option<RepetitionDetection> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| guard.push(chunk))).unwrap_or(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 按字符边界安全地把文本切成 ~40 字符的 chunk 喂给守卫（模拟 SSE delta），
    /// 返回第一个信号。
    fn feed(guard: &mut StreamRepetitionGuard, text: &str) -> Option<RepetitionDetection> {
        let chars: Vec<char> = text.chars().collect();
        let mut start = 0;
        while start < chars.len() {
            let end = (start + 40).min(chars.len());
            let chunk: String = chars[start..end].iter().collect();
            if let Some(signal) = guard.push(&chunk) {
                return Some(signal);
            }
            start = end;
        }
        None
    }

    fn push_all(guard: &mut StreamRepetitionGuard, text: &str) -> Option<RepetitionDetection> {
        feed(guard, text)
    }

    /// 喂完整段文本，收集全部信号（warning 后继续喂；interrupt 即停）。
    fn feed_all(guard: &mut StreamRepetitionGuard, text: &str) -> Vec<(&'static str, &'static str)> {
        let mut out = Vec::new();
        let chars: Vec<char> = text.chars().collect();
        let mut start = 0;
        while start < chars.len() {
            let end = (start + 40).min(chars.len());
            if let Some(signal) = guard.push(&chars[start..end].iter().collect::<String>()) {
                out.push((signal.kind, signal.level));
                if signal.level == "interrupt" {
                    break;
                }
            }
            start = end;
        }
        out
    }

    /// 换词打转式循环：4 组句子轮转，每组句内嵌唯一编号让逐字周期/n-gram
    /// 保持安静，只有语义检测能抓到。
    fn paraphrase_loop_text(rounds: usize) -> String {
        let cycle = [
            "OK let me finalize the decision about the wording of the line.",
            "Actually wait let me reconsider the exact wording one more time.",
            "Hmm but actually the spatial logic needs one more reconsideration.",
            "Let me make the edit and then reconsider whether it is right.",
        ];
        (0..rounds)
            .map(|i| format!("{} round{} ", cycle[i % 4], i))
            .collect()
    }

    #[test]
    fn semantic_detector_fires_on_paraphrase_loop() {
        let mut guard = StreamRepetitionGuard::semantic("reasoning");
        let signal = feed(&mut guard, &paraphrase_loop_text(300));
        assert!(signal.is_some(), "语义检测应在换词打转循环上触发");
        let signal = signal.unwrap();
        assert_eq!(signal.kind, "semantic");
        assert_eq!(signal.level, "interrupt");
    }

    #[test]
    fn semantic_detector_stays_quiet_on_diverse_text() {
        // 每句 6 个全不相同的 4 字母词：段间用词零重合，不应触发。
        let word = |n: usize| -> String {
            format!(
                "{}{}{}{}",
                (b'a' + (n / 17576) as u8) as char,
                (b'a' + ((n / 676) % 26) as u8) as char,
                (b'a' + ((n / 26) % 26) as u8) as char,
                (b'a' + (n % 26) as u8) as char
            )
        };
        let mut text = String::new();
        for i in 0..400 {
            let words: Vec<String> = (0..6).map(|k| word(i * 6 + k)).collect();
            text.push_str(&words.join(" "));
            text.push(' ');
        }
        let mut guard = StreamRepetitionGuard::semantic("reasoning");
        assert!(feed(&mut guard, &text).is_none(), "多样文本不应触发任何检测");
    }

    /// 64 个互不相同的 4 字母词：凑满周期确认档下限（floor 64 →
    /// 疑似需窗口 ≥128 token、确认需 ≥192 token）。
    fn unique_word(n: usize) -> String {
        format!(
            "{}{}{}{}",
            (b'a' + (n / 17576) as u8) as char,
            (b'a' + ((n / 676) % 26) as u8) as char,
            (b'a' + ((n / 26) % 26) as u8) as char,
            (b'a' + (n % 26) as u8) as char
        )
    }

    fn cycle_64() -> String {
        (0..64).map(unique_word).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn period_detector_warns_on_two_adjacent_cycles() {
        let mut guard = StreamRepetitionGuard::new("reasoning");
        // 64-token 周期块（=floor）：两连相同报疑似；窗口需 ≥128 token，
        // 尾缀填充保证不凑出第三连（否则升格确认）。
        let cycle = cycle_64();
        let text = format!("{} {} some unique filler tokens here now", cycle, cycle);
        let signals = feed_all(&mut guard, &text);
        assert_eq!(signals, vec![("repetition", "warning")], "两连相同周期应报疑似且仅此一条");
    }

    #[test]
    fn period_detector_interrupts_on_three_adjacent_cycles() {
        let mut guard = StreamRepetitionGuard::new("reasoning");
        // 纯周期文本：先疑似（两连），周期接上后三连确认截断。
        let signals = feed_all(&mut guard, &(cycle_64() + " ").repeat(8));
        assert!(!signals.is_empty(), "周期文本应有信号");
        assert_eq!(signals.last(), Some(&("repetition", "interrupt")), "三连相同周期应确认截断");
    }

    #[test]
    fn period_detector_ignores_markdown_table_furniture() {
        // 回归（2026-12-27 误拦实锤）：md 表格的分隔线/重复行结构对任意
        // 偶数位移都「相等」，floor 8 下被当成周期 8 连拦正文。floor 64 后
        // 表格区（<192 token）必须全静默。
        let mut guard = StreamRepetitionGuard::new("content");
        let mut text = String::new();
        for i in 0..12 {
            text.push_str(&format!("| 列{} | 数据 | 说明文字 |\n|---|---|---|\n", i));
        }
        let signals = feed_all(&mut guard, &text);
        assert!(signals.is_empty(), "表格结构不应触发周期检测，实际 {:?}", signals);
    }

    #[test]
    fn ngram_guard_still_fires_on_verbatim_loop() {
        // 逐字循环：周期检测先命中（疑似→确认），级别最终为截断。
        let text: String = (0..200)
            .map(|_| "the quick brown fox jumps over the lazy dog again and again. ")
            .collect();
        let mut guard = StreamRepetitionGuard::new("content");
        let signals = feed_all(&mut guard, &text);
        assert!(!signals.is_empty(), "逐字循环应触发检测");
        assert_eq!(signals.last(), Some(&("repetition", "interrupt")));
    }

    /// 语义矩阵校准（手动跑）：cargo test --lib calibrate_matrix -- --ignored --nocapture
    /// 对每段文本输出：段数、距离≥2 段的 Jaccard 最大值、有向包含度最大值、
    /// 以及 Jaccard>0.4 的段对清单——用于定阈值与换度量。
    #[test]
    #[ignore]
    fn calibrate_semantic_matrix() {
        let analyze = |label: &str, text: &str| {
            let mut buffer = String::new();
            let mut segments: Vec<HashSet<String>> = Vec::new();
            let chars: Vec<char> = text.chars().collect();
            let mut start = 0;
            while start < chars.len() {
                let end = (start + 40).min(chars.len());
                buffer.push_str(&chars[start..end].iter().collect::<String>());
                while let Some(part) = cut_segment_buffer(&mut buffer) {
                    segments.push(segment_content_words(&tokenize(&part)));
                }
                start = end;
            }
            let mut jaccard_max = 0.0f64;
            let mut containment_max = 0.0f64;
            let mut hot_pairs: Vec<(usize, usize, f64, f64)> = Vec::new();
            for i in 0..segments.len() {
                for j in (i + 2)..segments.len() {
                    let a = &segments[i];
                    let b = &segments[j];
                    if a.len() < 8 || b.len() < 8 {
                        continue;
                    }
                    let intersection = a.iter().filter(|word| b.contains(*word)).count() as f64;
                    let jaccard = intersection / (a.len() as f64 + b.len() as f64 - intersection);
                    let containment = (intersection / a.len() as f64).max(intersection / b.len() as f64);
                    jaccard_max = jaccard_max.max(jaccard);
                    containment_max = containment_max.max(containment);
                    if jaccard > 0.4 {
                        hot_pairs.push((i, j, jaccard, containment));
                    }
                }
            }
            println!(
                "MATRIX {label}: segments={} jaccard_max={:.3} containment_max={:.3} hot_pairs={:?}",
                segments.len(),
                jaccard_max,
                containment_max,
                hot_pairs
            );
        };
        if let Ok(text) = std::fs::read_to_string(
            r"C:\Users\ADMIN\AppData\Local\hermes\attachments\pasted_content_2026-12-26_14-26-56-026_d15c71.txt",
        ) {
            analyze("LOOP", &text);
        }
        // 生产会话被拦截/完成轮次的思考块（带标签目录）。
        let blocks_dir = r"C:\Users\ADMIN\AppData\Local\hermes\cache\scratch\prod_blocks";
        if let Ok(entries) = std::fs::read_dir(blocks_dir) {
            let mut files: Vec<_> = entries.filter_map(|e| e.ok()).collect();
            files.sort_by_key(|e| e.file_name());
            for entry in files {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("txt") {
                    continue;
                }
                if let Ok(text) = std::fs::read_to_string(&path) {
                    if text.chars().count() >= 200 {
                        analyze(&entry.file_name().to_string_lossy(), &text);
                    }
                }
            }
        }
        if let Ok(text) = std::fs::read_to_string(
            r"C:\Users\ADMIN\AppData\Roaming\com.lyra.app\state\ledgers\agent_842798d7-b80c-4978-a335-8876db820db9.json",
        ) {
            if let Ok(messages) = serde_json::from_str::<Vec<serde_json::Value>>(&text) {
                for (index, message) in messages.iter().enumerate() {
                    if message.get("role").and_then(|v| v.as_str()) != Some("assistant") {
                        continue;
                    }
                    let Some(reasoning) = message.get("reasoning_content").and_then(|v| v.as_str())
                    else {
                        continue;
                    };
                    if reasoning.chars().count() < 1500 {
                        continue;
                    }
                    analyze(&format!("NORMAL#{index}"), reasoning);
                }
            }
        }
    }

    /// 真实样本校准（手动跑）：cargo test --lib calibrate -- --ignored --nocapture
    /// LOOP = 用户提供的换词循环原文；NORMAL = 账本里的真实思考轮次。
    #[test]
    #[ignore]
    fn calibrate_on_real_streams() {
        let report = |label: &str, text: &str| {
            let mut guard = StreamRepetitionGuard::semantic("reasoning");
            let mut signals: Vec<String> = Vec::new();
            let chars: Vec<char> = text.chars().collect();
            let mut start = 0;
            while start < chars.len() {
                let end = (start + 40).min(chars.len());
                let chunk: String = chars[start..end].iter().collect();
                if let Some(signal) = guard.push(&chunk) {
                    signals.push(format!(
                        "{}/{}@{}tok({:.0}%,period={})",
                        signal.kind,
                        signal.level,
                        signal.sampled_tokens,
                        signal.duplicate_ratio * 100.0,
                        signal.period_tokens
                    ));
                    if signal.level == "interrupt" {
                        break;
                    }
                }
                start = end;
            }
            println!("CALIB {label}: chars={} signals={:?}", text.chars().count(), signals);
        };
        if let Ok(text) = std::fs::read_to_string(
            r"C:\Users\ADMIN\AppData\Local\hermes\attachments\pasted_content_2026-12-26_14-26-56-026_d15c71.txt",
        ) {
            report("LOOP", &text);
        }
        // 生产会话的思考块（caught/completed 标签目录）：验证新阈值下
        // 自我辩论轮次静默、真循环仍被确认。
        let blocks_dir = r"C:\Users\ADMIN\AppData\Local\hermes\cache\scratch\prod_blocks";
        if let Ok(entries) = std::fs::read_dir(blocks_dir) {
            let mut files: Vec<_> = entries.filter_map(|e| e.ok()).collect();
            files.sort_by_key(|e| e.file_name());
            for entry in files {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("txt") {
                    continue;
                }
                if let Ok(text) = std::fs::read_to_string(&path) {
                    if text.chars().count() >= 200 {
                        report(&entry.file_name().to_string_lossy(), &text);
                    }
                }
            }
        }
        if let Ok(text) = std::fs::read_to_string(
            r"C:\Users\ADMIN\AppData\Roaming\com.lyra.app\state\ledgers\agent_842798d7-b80c-4978-a335-8876db820db9.json",
        ) {
            if let Ok(messages) = serde_json::from_str::<Vec<serde_json::Value>>(&text) {
                for (index, message) in messages.iter().enumerate() {
                    if message.get("role").and_then(|v| v.as_str()) != Some("assistant") {
                        continue;
                    }
                    let Some(reasoning) = message.get("reasoning_content").and_then(|v| v.as_str()) else { continue };
                    if reasoning.chars().count() < 1500 {
                        continue;
                    }
                    report(&format!("NORMAL#{index}"), reasoning);
                }
            }
        }
    }
}