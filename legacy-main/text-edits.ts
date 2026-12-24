/**
 * 与 IO 无关的纯内存文本编辑原语（Zed 风格）：
 * 唯一的改文语义是「原文片段 old_text → 新文本 new_text」，同一文件内按顺序原子执行
 * （edit_file），任一项失败则整体不写盘。不再向模型暴露行号区间工具，
 * 但保留旧的行号调用到文本调用的确定性转换（legacyWriteToolCall），避免历史会话里
 * 沿用旧工具名时白白浪费一轮纠错。
 * 每个子操作都会把此前已记录的行区间映射到最新坐标，便于 UI 展示最终真实行号。
 */

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)

export type EditRange = { start: number; end: number }

/** read_file 每行带 `N | ` 前缀（也兼容 `N\t` 形式）；模型照抄时常常连行号一起复制。 */
const stripReadLinePrefix = (line: string): string =>
  line.replace(/^\s*\d+ \| /, '').replace(/^\s*\d+\t/, '')

/** 事前预防而非失败重试：按目标文件的实际换行风格自适应模型给的片段。 */
const adaptNewlines = (current: string, value: string): string =>
  /\r?\n/.test(value) && value.includes('\r\n') !== current.includes('\r\n')
    ? value.replace(/\r?\n/g, current.includes('\r\n') ? '\r\n' : '\n')
    : value

type TextMatch = { index: number; length: number; line: number }

const lineOfOffset = (current: string, index: number): number =>
  current.slice(0, index).split(/\r?\n/).length

const occurrences = (current: string, needle: string): number[] => {
  const lines: number[] = []
  let cursor = 0
  while (cursor <= current.length - needle.length) {
    const index = current.indexOf(needle, cursor)
    if (index < 0) break
    lines.push(lineOfOffset(current, index))
    cursor = index + Math.max(1, needle.length)
  }
  return lines
}

/**
 * 只返回“整行对齐”的命中：片段要么占满整行，要么从行首延伸到行尾。
 * 这一步必须先于普通子串匹配：否则 `L2` 这种短片段会被 `L12`、`L20` 里的子串误判为歧义。
 */
const alignedOccurrences = (current: string, needle: string): TextMatch[] => {
  const matches: TextMatch[] = []
  let cursor = 0
  while (cursor <= current.length - needle.length) {
    const index = current.indexOf(needle, cursor)
    if (index < 0) break
    const end = index + needle.length
    const atLineStart = index === 0 || current[index - 1] === '\n'
    const atLineEnd = end === current.length || current[end] === '\n' || current[end] === '\r'
    if (atLineStart && atLineEnd) matches.push({ index, length: needle.length, line: lineOfOffset(current, index) })
    cursor = index + Math.max(1, needle.length)
  }
  return matches
}

/**
 * 逐行宽松匹配：忽略每行的缩进与行尾空白差异，但要求按整行对齐命中，
 * 避免把某行中间的一小段当成整块替换。返回全部命中的字符区间。
 */
const looseLineMatches = (current: string, wantedLines: string[]): TextMatch[] => {
  const lines = current.split(/\r?\n/)
  const offsets: number[] = []
  let cursor = 0
  for (const line of lines) {
    offsets.push(cursor)
    cursor += line.length + 1
  }
  const normalized = lines.map((line) => line.trim())
  const wanted = wantedLines.map((line) => line.trim())
  if (!wanted.length) return []
  const matches: TextMatch[] = []
  for (let start = 0; start + wanted.length <= lines.length; start += 1) {
    let hit = true
    for (let offset = 0; offset < wanted.length; offset += 1) {
      if (normalized[start + offset] !== wanted[offset]) {
        hit = false
        break
      }
    }
    if (!hit) continue
    const firstLine = lines[start]
    const lastLine = lines[start + wanted.length - 1]
    const index = offsets[start] + (firstLine.length - firstLine.trimStart().length)
    const endIndex =
      offsets[start + wanted.length - 1] + lastLine.trimEnd().length
    matches.push({ index, length: Math.max(0, endIndex - index), line: start + 1 })
  }
  return matches
}

const ambiguityError = (relative: string, count: number, hitLines: number[]): Error => {
  const visibleLines = hitLines.slice(0, 12).join('、')
  const more = hitLines.length > 12 ? ` 等 ${hitLines.length} 处` : ''
  return new Error(
    `old_text 在 ${relative} 出现 ${count} 次（起始行：${visibleLines}${more}），无法唯一定位；文件未修改。请多带一行上下上下文使其唯一后重试。`
  )
}

const noMatchError = (relative: string): Error =>
  new Error(
    [
      `old_text 在 ${relative} 中匹配失败（出现 0 次），文件未修改。`,
      '请勿原样重试同一参数：先 read_file 重取目标区间，再让 old_text 恰好等于该区间的连续原文（可只取目标行及上下各一行，够唯一即可）。',
      '常见原因：原文已被改动、漏抄或多抄了行、行首缩进不同、中文引号与英文引号不同、old_text 携带了 read_file 的行号。'
    ].join('\n')
  )

/**
 * 定位阶梯：先试“整行对齐”命中（误伤最少），再试普通子串唯一命中，
 * 最后才退化到忽略缩进与行尾空白的整行宽松匹配；每一步都要求唯一，歧义时直接报出候选行号。
 */
export const findUniqueTextMatch = (
  current: string,
  rawOldText: string,
  relative: string
): TextMatch => {
  const stripped = rawOldText.split(/\r?\n/).map(stripReadLinePrefix).join('\n')
  const candidates = [
    ...new Set([
      rawOldText,
      adaptNewlines(current, rawOldText),
      stripped,
      adaptNewlines(current, stripped)
    ])
  ].filter((candidate) => candidate.length > 0)
  // 第一轮：整行对齐。短片段被其他长行包含时，这里就能唯一定位。
  for (const candidate of candidates) {
    const aligned = alignedOccurrences(current, candidate)
    if (aligned.length === 1) return aligned[0]
    if (aligned.length > 1) {
      throw ambiguityError(relative, aligned.length, aligned.map((match) => match.line))
    }
  }
  // 第二轮：行内片段替换（小说改句、代码改字最常见）。
  for (const candidate of candidates) {
    const hitLines = occurrences(current, candidate)
    if (hitLines.length === 1) {
      return { index: current.indexOf(candidate), length: candidate.length, line: hitLines[0] }
    }
    if (hitLines.length > 1) throw ambiguityError(relative, hitLines.length, hitLines)
  }
  const loose = looseLineMatches(current, rawOldText.split(/\r?\n/).map(stripReadLinePrefix))
  if (loose.length === 1) return loose[0]
  if (loose.length > 1) {
    throw ambiguityError(relative, loose.length, loose.map((match) => match.line))
  }
  throw noMatchError(relative)
}

/**
 * edit_file：同一文件内按顺序原子执行多处「old_text → new_text」编辑。
 * collected 可选：逐项记录写入后新内容占用的行区间，让 UI 与模型看到到底改了哪几行。
 */
export const applyTextEdits = (
  current: string,
  args: Record<string, unknown>,
  collected?: EditRange[]
): string => {
  const relative = text(args.path).trim() || '未指定文件'
  const rawEdits = args.edits
  const edits = Array.isArray(rawEdits) ? rawEdits : null
  if (!edits?.length) {
    throw new Error('edit_file 参数错误：edits 必须是非空数组，文件未修改')
  }
  const writtenLineCount = (value: string): number =>
    value === '' ? 0 : value.split(/\r?\n/).length
  // 后续子项会增删行数，先把已记录的区间映射到最新坐标，再记录本项自身区间。
  const remapCollected = (
    replacedStart: number,
    replacedEnd: number,
    newLineCount: number
  ): void => {
    if (!collected?.length) return
    const delta = newLineCount - Math.max(0, replacedEnd - replacedStart + 1)
    if (!delta) return
    for (const range of collected) {
      if (range.start > replacedEnd) {
        range.start += delta
        range.end += delta
      } else if (range.end > replacedEnd) {
        range.end += delta
      }
    }
  }
  let content = current
  edits.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`edit_file 第 ${index + 1} 项必须是 {"old_text":...,"new_text":...} 对象，文件未修改`)
    }
    const item = raw as Record<string, unknown>
    const oldText = text(item.old_text ?? item.oldText ?? item.search)
    const newText = text(item.new_text ?? item.newText ?? item.replacement ?? item.content)
    try {
      if (oldText === '' && newText === '') {
        throw new Error('old_text 与 new_text 同时为空，这一项没有任何可执行的修改')
      }
      const newline = content.includes('\r\n') ? '\r\n' : '\n'
      const replacement = newText.includes('\r\n') !== content.includes('\r\n')
        ? newText.replace(/\r?\n/g, newline)
        : newText
      // 空 old_text = 追加到文件末尾，省掉「先读最后一行再拼」的多余往返。
      const appending = oldText === ''
      const writtenText = appending && content !== '' && !content.endsWith('\n')
        ? `${newline}${replacement}`
        : replacement
      const startLine = appending
        ? (content === '' ? 1 : content.split(/\r?\n/).length + (content.endsWith('\n') ? 0 : 1))
        : 0
      const matched: TextMatch = appending
        ? { index: content.length, length: 0, line: startLine }
        : findUniqueTextMatch(content, oldText, relative)
      const written = writtenLineCount(replacement)
      // 删除整行是最高频的“空 new_text”用法：匹配恰好覆盖整行时连同行换行符一起吃掉，
      // 否则只会留下一个空行，与模型对「删除 L8」的直觉不符。
      let matchIndex = matched.index
      let matchLength = matched.length
      if (replacement === '' && matchLength > 0) {
        const lineBreakBefore = (offset: number): boolean => {
          let cursor = offset
          while (cursor > 0 && /[ \t]/.test(content[cursor - 1])) cursor -= 1
          return cursor === 0 || content[cursor - 1] === '\n'
        }
        const startsAtLineStart = lineBreakBefore(matchIndex)
        let tail = matchIndex + matchLength
        while (tail < content.length && /[ \t]/.test(content[tail])) tail += 1
        const endsAtLineEnd = tail >= content.length || content[tail] === '\n' || content[tail] === '\r'
        if (startsAtLineStart && endsAtLineEnd) {
          if (tail < content.length) {
            // 必须整对吃掉 \r\n，否则 CRLF 文件会残留孤立的半个换行符。
            const breakLength =
              content[tail] === '\r' && content[tail + 1] === '\n' ? 2 : 1
            matchLength = tail + breakLength - matchIndex
          } else if (matchIndex > 0) {
            // 最后一行只能向前吃换行符，否则会把倒数第二行的分隔符一起删掉。
            const breakLength =
              content[matchIndex - 1] === '\n' && content[matchIndex - 2] === '\r' ? 2 : 1
            matchIndex -= breakLength
            matchLength += breakLength
          }
        }
      }
      content = `${content.slice(0, matchIndex)}${writtenText}${content.slice(matchIndex + matchLength)}`
      if (collected) {
        // 追加不取代任何已有行，因此用空区间参与坐标映射。
        remapCollected(matched.line, appending ? matched.line - 1 : matched.line + Math.max(0, oldText.split(/\r?\n/).length - 1), written)
        collected.push({
          start: matched.line,
          end: written ? matched.line + written - 1 : matched.line
        })
      }
    } catch (error) {
      throw new Error(
        `edit_file 第 ${index + 1}/${edits.length} 项失败：${
          error instanceof Error ? error.message : String(error)
        }（所有编辑均未写盘）`
      )
    }
  })
  return content
}

// ── 旧行号工具的确定性兼容层 ────────────────────────────────────────────────
// 历史会话或模型习惯可能仍发出 create_file / replace_lines / insert_lines / multi_edit。
// 这里把它们确定性地翻译成新的 write_file / edit_file 调用，而不是让模型空转一轮。

const sliceLines = (current: string, start: number, end: number): string | null => {
  const lines = current === '' ? [] : current.split(/\r?\n/)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start < 1 || end < start || end > lines.length) return null
  return lines.slice(start - 1, end).join('\n')
}

/** 把「在第 reference 行前/后插入」翻译成「锚点行 → 新内容 + 锚点行」的整行替换。 */
const legacyInsertEdit = (
  current: string,
  placement: string,
  referenceLine: number,
  content: string
): Record<string, unknown> | null => {
  const lines = current === '' ? [] : current.split(/\r?\n/)
  if (content === '') return null
  if (!lines.length) return { old_text: '', new_text: content }
  if (placement === 'file_start' || (!placement && !referenceLine)) {
    return { old_text: lines[0], new_text: `${content}\n${lines[0]}` }
  }
  const anchor =
    placement === 'file_end' ? lines.length : referenceLine
  const anchorText = sliceLines(current, anchor, anchor)
  if (anchorText === null) return null
  return placement === 'before_line'
    ? { old_text: anchorText, new_text: `${content}\n${anchorText}` }
    : { old_text: anchorText, new_text: `${anchorText}\n${content}` }
}

export const legacyWriteToolCall = (
  name: string,
  current: string,
  args: Record<string, unknown>
): { toolName: 'write_file' | 'edit_file'; arguments: Record<string, unknown>; note: string } | null => {
  const relative = text(args.path).trim() || '未指定文件'
  if (name === 'create_file') {
    return {
      toolName: 'write_file',
      arguments: { path: args.path, content: text(args.content) },
      note: `旧工具 create_file 已自动转为 write_file（${relative}）`
    }
  }
  if (name === 'replace_lines') {
    const oldText = sliceLines(current, Number(args.start_line), Number(args.end_line))
    if (oldText === null) return null
    return {
      toolName: 'edit_file',
      arguments: {
        path: args.path,
        edits: [{ old_text: oldText, new_text: text(args.content) }]
      },
      note: `旧工具 replace_lines 的第 ${String(args.start_line)}-${String(args.end_line)} 行区间已按当前文件内容转为 edit_file 文本替换`
    }
  }
  if (name === 'insert_lines') {
    const edit = legacyInsertEdit(
      current,
      text(args.placement),
      Number(args.reference_line),
      text(args.content)
    )
    if (!edit) return null
    return {
      toolName: 'edit_file',
      arguments: { path: args.path, edits: [edit] },
      note: `旧工具 insert_lines（${text(args.placement) || 'file_start'}）已按锚点行转为 edit_file 插入`
    }
  }
  if (name === 'multi_edit') {
    const items = Array.isArray(args.edits) ? args.edits : []
    const edits: Record<string, unknown>[] = []
    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const item = raw as Record<string, unknown>
      const operation = text(item.operation).trim() || 'replace_lines'
      if (operation === 'replace_text') {
        edits.push({ old_text: text(item.search), new_text: text(item.replacement) })
        continue
      }
      if (operation === 'insert') {
        const edit = legacyInsertEdit(
          current,
          text(item.placement),
          Number(item.reference_line),
          text(item.content)
        )
        if (!edit) return null
        edits.push(edit)
        continue
      }
      if (operation !== 'replace_lines') return null
      const oldText = sliceLines(current, Number(item.start_line), Number(item.end_line))
      if (oldText === null) return null
      edits.push({ old_text: oldText, new_text: text(item.content) })
    }
    if (!edits.length) return null
    return {
      toolName: 'edit_file',
      arguments: { path: args.path, edits },
      note: `旧工具 multi_edit 的 ${edits.length} 处编辑已按当前文件内容转为 edit_file`
    }
  }
  return null
}
