export interface ReadFileWindow {
  start: number
  end: number
}

export interface OutlineEntry {
  line: number
  text: string
}

// 启发式声明扫描：多语言常见定义行模式 + Markdown 章节标题。
// 目标是“一把看清结构”，允许少量漏报/误报，不替代精读。
const OUTLINE_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+[\w$]+/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function|\(|[\w$]+\s*=>)/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+[\w$]+/,
  /^\s*(?:export\s+)?(?:interface|type|enum|namespace)\s+[\w$]+/,
  /^\s*(?:async\s+)?def\s+\w+/,
  /^\s*class\s+\w+.*:\s*$/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+\w+/,
  /^\s*(?:pub\s+)?(?:struct|enum|impl|trait|mod)\s+\w+/,
  /^\s*func\s+(?:\([^)]*\)\s*)?\w+/,
  /^\s*(?:public|private|protected|internal)\s+(?:static\s+)?[\w<>\[\],\s]+\s+\w+\s*\(/,
  /^\s*#{1,4}\s+\S/
]

export function outlineCodeLines(
  lines: string[],
  maxEntries = 400
): { entries: OutlineEntry[]; truncated: boolean } {
  const entries: OutlineEntry[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim()) continue
    if (OUTLINE_PATTERNS.some((pattern) => pattern.test(line))) {
      entries.push({ line: index + 1, text: line.trim().slice(0, 160) })
      if (entries.length >= maxEntries) {
        return { entries, truncated: true }
      }
    }
  }
  return { entries, truncated: false }
}

function clampLine(value: number, totalLines: number): number {
  return Math.min(totalLines, Math.max(1, Math.trunc(value)))
}

export function expandReadFileWindow(
  totalLines: number,
  requestedStart: number,
  requestedEnd: number,
  minimumLines = 0
): ReadFileWindow {
  const safeTotal = Math.max(1, Math.trunc(totalLines))
  const start = clampLine(Math.min(requestedStart, requestedEnd), safeTotal)
  const end = clampLine(Math.max(requestedStart, requestedEnd), safeTotal)
  const size = Math.min(Math.max(0, Math.trunc(minimumLines)), safeTotal)
  if (size <= 1 || end - start + 1 >= size) return { start, end }
  // 请求区间不足最小行数时，以区间中点为锚向两侧补足；贴近文件首尾时整体平移保尺寸。
  const midpoint = Math.floor((start + end) / 2)
  const half = Math.floor((size - 1) / 2)
  let expandedStart = Math.max(1, midpoint - half)
  const expandedEnd = Math.min(safeTotal, expandedStart + size - 1)
  expandedStart = Math.max(1, expandedEnd - size + 1)
  return { start: expandedStart, end: expandedEnd }
}
