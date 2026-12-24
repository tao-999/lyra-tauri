import iconv from 'iconv-lite'

/**
 * 终端 / 命令输出的逐行解码器。
 *
 * 中文 Windows 上 cmd.exe 与许多原生工具按 OEM 代码页（GB18030/GBK）输出，
 * 而 node 系工具输出 UTF-8，同一条输出流里两者可能混在一起（例如 cmd 自己的
 * 报错信息 + npx 的 UTF-8 正文）。整条流一次性解码必然牺牲一边：
 * setEncoding('utf8') 会把 GBK 字节解成一串 U+FFFD 替换符（界面上的菱形乱码）。
 *
 * 0x0A 永远不会作为 GBK 尾字节出现（尾字节范围 0x40–0xFE 且排除 0x7F），
 * 因此按 0x0A 切出完整行对两种编码都安全；再逐行先试严格 UTF-8、失败回退
 * GB18030，混合流即可各归各位。chunk 边界留下的残行暂存 pending，与下一块
 * 合并后再解；进程结束时由 flush() 收尾。
 *
 * 除编码之外，这里还兜住两类「格式不支持」造成的乱码：
 * 1. ANSI 转义序列（颜色、光标移动、清行、OSC 标题）。纯文本 <pre> 与模型都
 *    读不懂它们，留着就是 ESC[3?25l 这类噪声，还白烧 Token。
 * 2. UTF-16LE 输出（部分 .NET 程序与 PowerShell 重定向）。按 UTF-8 解会得到
 *    每隔一个字符插一个 NUL 的「拉开间距」乱码。
 *
 * 交互终端（xterm.js + node-pty）不走这里：它自带转义解析，必须保留原始 ANSI。
 */

// ANSI 转义序列，按 ECMA-48 拆成四支，顺序不可调换：
//   CSI  ESC [ 参数区 中间区 终字节(0x40–0x7E)
//   OSC  ESC ] 载荷 BEL 或 ST(ESC \)
//   DCS/SOS/PM/APC  ESC P/X/^/_ 载荷 ST
//   Fe/Fs  ESC 跟单字符（0x40–0x5F）
// 载荷一律设上限，避免未闭合序列把整段输出吞掉或引发回溯爆炸。
const ansiSequencePattern =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]{0,4096}(?:\u0007|\u001b\\)|[PX^_][^\u001b]{0,4096}\u001b\\|[@-Z\\-_])/g

// 除 \t(09)、\n(0A)、\r(0D) 之外的 C0 控制符与 DEL：退格、响铃、垂直制表等。
// 它们在纯文本里只会渲染成方块，或把上一行的字直接吃掉。
const controlCharacterPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** 把一段终端文本收拾成可读纯文本：统一换行、去 ANSI 转义、去控制符。 */
export function sanitizeTerminalText(value: string): string {
  if (!value) return value
  return value
    .replace(/\r\n/g, '\n')
    .replace(ansiSequencePattern, '')
    .replace(controlCharacterPattern, '')
}

/**
 * UTF-16LE 判定：带 BOM 直接认定；无 BOM 时看奇数位 NUL 比例——
 * UTF-16LE 的 ASCII 文本每隔一个字节就是 0x00，普通 UTF-8/GBK 流几乎不会这样。
 */
function looksLikeUtf16Le(buffer: Buffer): boolean {
  if (buffer.length < 8) return false
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return true
  const samples = Math.min(buffer.length, 1024)
  let nulAtOdd = 0
  let pairs = 0
  for (let index = 1; index < samples; index += 2) {
    pairs += 1
    if (buffer[index] === 0x00) nulAtOdd += 1
  }
  return pairs > 0 && nulAtOdd / pairs >= 0.75
}

function stripByteOrderMark(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value
}

export class TerminalOutputDecoder {
  // 显式标注为 Buffer<ArrayBufferLike>：subarray 回的是 ArrayBufferLike，
  // 靠 Buffer.alloc(0) 推断会得到更窄的 Buffer<ArrayBuffer>，赋值即报错。
  private pending: Buffer = Buffer.alloc(0)
  /** 一旦判定为 UTF-16LE 就锁定，避免同一条流里两种编码来回摇摆。 */
  private utf16 = false

  push(chunk: Buffer | string): string {
    // 入口统一归一成字节：上游流若被 setEncoding 过、或数据在上游已被解码，
    // data 事件会直接给字符串。此时 pending 为空的话 merged === chunk 原样透传，
    // 后面的 Buffer.concat / subarray 都会在非 Buffer 上直接炸掉主进程
    // （TypeError: merged.subarray is not a function）。字符串按 UTF-8 转回字节，
    // 真字节流（未设 encoding）走 isBuffer 快路径，零拷贝语义不变。
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const merged = this.pending.length ? Buffer.concat([this.pending, data]) : data
    if (this.utf16 || looksLikeUtf16Le(merged)) {
      this.utf16 = true
      return this.splitUtf16Lines(merged)
    }
    let start = 0
    let decoded = ''
    for (let index = 0; index < merged.length; index += 1) {
      if (merged[index] !== 0x0a) continue
      // 切片必须含 0x0a 本身（index + 1）：之前切到 index 为止，换行符被整行
      // 丢弃，多行输出会挤成一行（hello\nworld → helloworld）。
      decoded += decodeTerminalLine(merged.subarray(start, index + 1))
      start = index + 1
    }
    this.pending = merged.subarray(start)
    return sanitizeTerminalText(decoded)
  }

  flush(): string {
    const rest = this.pending
    this.pending = Buffer.alloc(0)
    if (!rest.length) return ''
    return sanitizeTerminalText(
      this.utf16 ? stripByteOrderMark(rest.toString('utf16le')) : decodeTerminalLine(rest)
    )
  }

  /** UTF-16LE 的行结束符是 0A 00；按它切行，落单的半字节留在 pending 等下一块。 */
  private splitUtf16Lines(buffer: Buffer): string {
    let start = 0
    let decoded = ''
    for (let index = 0; index + 1 < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a || buffer[index + 1] !== 0x00) continue
      // 同上：连同 0a 00 两字节一起解出，行尾换行才不会被丢掉。
      decoded += stripByteOrderMark(buffer.subarray(start, index + 2).toString('utf16le'))
      start = index + 2
    }
    this.pending = buffer.subarray(start)
    return sanitizeTerminalText(decoded)
  }
}

// 复用同一个 fatal TextDecoder：它能在解码的同时校验 UTF-8，避免先校验再解一遍。
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

function decodeTerminalLine(line: Buffer): string {
  try {
    return utf8FatalDecoder.decode(line)
  } catch {
    return iconv.decode(line, 'gb18030')
  }
}