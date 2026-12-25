export const markdownKatexOptions = {
  throwOnError: false,
  strict: 'ignore' as const,
  globalGroup: true,
  macros: {
    '\\RR': '\\mathbb{R}',
    '\\NN': '\\mathbb{N}',
    '\\ZZ': '\\mathbb{Z}',
    '\\QQ': '\\mathbb{Q}',
    '\\CC': '\\mathbb{C}',
    '\\abs': '\\left\\lvert #1 \\right\\rvert',
    '\\norm': '\\left\\lVert #1 \\right\\rVert',
    '\\set': '\\left\\{ #1 \\right\\}',
    '\\vect': '\\boldsymbol{#1}'
  }
}

function normalizeBareMathEnvironments(segment: string): string {
  return segment
    .replace(
      /\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g,
      (_match, formula: string) => `\n\n$$\n${formula.trim()}\n$$\n\n`
    )
    .replace(
      /\\begin\{align\*?\}([\s\S]*?)\\end\{align\*?\}/g,
      (_match, formula: string) =>
        `\n\n$$\n\\begin{aligned}\n${formula.trim()}\n\\end{aligned}\n$$\n\n`
    )
    .replace(
      /\\begin\{gather\*?\}([\s\S]*?)\\end\{gather\*?\}/g,
      (_match, formula: string) =>
        `\n\n$$\n\\begin{gathered}\n${formula.trim()}\n\\end{gathered}\n$$\n\n`
    )
}

export function normalizeMarkdownMath(value: string): string {
  return value
    .split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]*?\$\$)/g)
    .map((segment, index) => {
      if (index % 2 === 1) return segment
      return normalizeBareMathEnvironments(segment)
        .replace(
          /\\\[([\s\S]*?)\\\]/g,
          (_match, formula: string) => `\n\n$$\n${formula.trim()}\n$$\n\n`
        )
        .replace(
          /\\\(([\s\S]*?)\\\)/g,
          (_match, formula: string) => `$${formula.trim()}$`
        )
    })
    .join('')
}

// ── 模型/思考输出统一预处理（正文与思考共用，喂给渲染器之前）──────────────
// 两条通用规则（代码块、行内代码、数学式内部一律不动）：
// 1) 字面转义符 \n / \r\n / \t / \" → 真实字符：模型常把工具输出里的 JSON
//    转义序列原样抄进正文/思考，markdown 会把反斜杠+n 当两个字符显示成 "\n"。
// 2) 尖括号伪标签 <xxx> → 反引号代码段：不是白名单 HTML 的尖括号片段
//    （如 <matched line>、<function=...>）会被渲染器 sanitize 整个吞掉看不见；
//    转成代码段保证「看得见、不变形」。常见 HTML 标签与 <https://…> 自动链接放行。
const RICH_HTML_TAGS =
  /^(?:br|b|strong|i|em|u|s|del|ins|sub|sup|mark|small|code|pre|kbd|span|div|p|a|img|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|h[1-6]|hr|blockquote|figure|figcaption|details|summary)(?:\s[^<>]*)?$/i

export function normalizeModelMarkdown(value: string): string {
  return value
    .split(
      /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/g
    )
    .map((segment, index) => {
      if (index % 2 === 1) return segment
      return segment
        .replace(/\\r\\n|\\n/g, '\n')
        .replace(/\\t/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/<(\/?[A-Za-z][^<>\n]{0,79})>/g, (match, inner: string) => {
          const trimmed = inner.trim()
          if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return match
          if (RICH_HTML_TAGS.test(trimmed)) return match
          return '`' + match + '`'
        })
    })
    .join('')
}
