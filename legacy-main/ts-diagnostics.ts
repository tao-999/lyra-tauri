import fs from 'node:fs'
import path from 'node:path'

type TypeScript = typeof import('typescript')

/**
 * 编辑器级诊断（diagnostics 工具的后端）：按 workspaceRoot 缓存一个常驻的
 * TypeScript LanguageService，改完代码直接增量取错，比重跑 tsc/构建快得多。
 * 文件版本用 mtime 判定，编辑器或 edit_file 写盘后无需手动失效缓存。
 */

const SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const SCAN_EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'out', 'build', 'release', 'coverage', '.git', '.cache'])
const SCAN_MAX_DEPTH = 4
const MAX_SUMMARY_FILES = 40
const MAX_FILE_DIAGNOSTICS = 100

let typescriptLoad: Promise<TypeScript | null> | undefined

async function loadTypeScript(): Promise<TypeScript | null> {
  typescriptLoad ??= import('typescript')
    .then((module) => ((module as { default?: TypeScript }).default ?? (module as unknown as TypeScript)))
    .catch(() => null)
  return typescriptLoad
}

type DiagnosticEntry = {
  file: string
  line?: number
  column?: number
  severity: 'error' | 'warning' | 'info'
  code: number
  message: string
}

function toEntry(ts: TypeScript, root: string, diagnostic: ts_DiagnosticLike): DiagnosticEntry {
  const position =
    diagnostic.file && typeof diagnostic.start === 'number'
      ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
      : undefined
  return {
    file: path
      .relative(root, (diagnostic.file?.fileName ?? root).split('/').join(path.sep))
      .split('\\')
      .join('/'),
    ...(position ? { line: position.line + 1, column: position.character + 1 } : {}),
    severity:
      diagnostic.category === ts.DiagnosticCategory.Error
        ? 'error'
        : diagnostic.category === ts.DiagnosticCategory.Warning
          ? 'warning'
          : 'info',
    code: diagnostic.code,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
  }
}

type ts_DiagnosticLike = import('typescript').Diagnostic

function scanProjectFiles(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > SCAN_MAX_DEPTH) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SCAN_EXCLUDED_DIRS.has(entry.name)) walk(path.join(dir, entry.name), depth + 1)
      } else if (SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        found.push(path.join(dir, entry.name))
      }
    }
  }
  walk(root, 0)
  return found
}

function createProject(ts: TypeScript, root: string) {
  const configFile = ['tsconfig.json', 'jsconfig.json']
    .map((name) => path.join(root, name))
    .find((candidate) => fs.existsSync(candidate))
  const parsed = configFile
    ? ts.getParsedCommandLineOfConfigFile(configFile, {}, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: () => undefined
      })
    : undefined
  const baseFiles = parsed?.fileNames ?? scanProjectFiles(root)
  const extraFiles = new Set<string>()
  const host: import('typescript').LanguageServiceHost = {
    getScriptFileNames: () => (extraFiles.size ? [...baseFiles, ...extraFiles] : [...baseFiles]),
    getScriptVersion: (fileName) => {
      try {
        return fs.statSync(fileName).mtimeMs.toString(36)
      } catch {
        return 'deleted'
      }
    },
    getScriptSnapshot: (fileName) => {
      if (!fs.existsSync(fileName)) return undefined
      return ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'))
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () =>
      parsed?.options ?? { allowJs: true, checkJs: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (fileName) => fs.existsSync(fileName),
    readFile: (fileName) => (fs.existsSync(fileName) ? fs.readFileSync(fileName, 'utf8') : undefined),
    directoryExists: (directoryName) => fs.existsSync(directoryName),
    getDirectories: (directoryName) => {
      try {
        return fs.readdirSync(directoryName, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
      } catch {
        return []
      }
    }
  }
  const service = ts.createLanguageService(host)
  return { service, addFile: (fileName: string) => extraFiles.add(fileName) }
}

const projects = new Map<string, ReturnType<typeof createProject>>()

function getProject(ts: TypeScript, root: string) {
  const key = root.toLowerCase()
  let project = projects.get(key)
  if (!project) {
    project = createProject(ts, root)
    projects.set(key, project)
  }
  return project
}

/** path 缺省时返回项目级错误/警告计数摘要；传 path 时返回该文件的逐条诊断。 */
export async function collectWorkspaceDiagnostics(
  workspaceRoot: string,
  relativePath?: string
): Promise<Record<string, unknown>> {
  const ts = await loadTypeScript()
  if (!ts) {
    return {
      error: 'typescript 依赖不可用，无法初始化诊断服务；请改用 terminal 运行项目的构建或测试命令。'
    }
  }
  const root = path.resolve(workspaceRoot)
  const project = getProject(ts, root)

  if (relativePath) {
    const absolute = path.resolve(root, relativePath)
    if (absolute !== root && !absolute.startsWith(root + path.sep)) {
      return { error: `诊断路径越出当前工作区：${relativePath}` }
    }
    if (!SUPPORTED_EXTENSIONS.has(path.extname(absolute).toLowerCase())) {
      return { error: `diagnostics 目前只支持 TS/JS 文件（${SUPPORTED_EXTENSIONS.size} 类扩展名），其它语言请用构建或测试命令检查。` }
    }
    if (!fs.existsSync(absolute)) {
      return { error: `文件不存在：${relativePath}` }
    }
    project.addFile(absolute)
    const diagnostics = [
      ...project.service.getSyntacticDiagnostics(absolute),
      ...project.service.getSemanticDiagnostics(absolute)
    ]
    const relative = path.relative(root, absolute).split('\\').join('/')
    return {
      path: relative,
      status: diagnostics.length ? 'issues' : 'clean',
      total: diagnostics.length,
      diagnostics: diagnostics.slice(0, MAX_FILE_DIAGNOSTICS).map((d) => toEntry(ts, root, d))
    }
  }

  const program = project.service.getProgram()
  if (!program) return { error: '诊断服务初始化失败，请确认工作区内的 tsconfig/jsconfig 是否可用。' }
  let totalErrors = 0
  let totalWarnings = 0
  const fileSummaries: Array<{ file: string; errors: number; warnings: number; sample?: string }> = []
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue
    // Program 内部把 fileName 规范成正斜杠，Windows 下必须归一后再和 root 比较。
    const normalized = sourceFile.fileName.split('/').join(path.sep)
    if (!normalized.startsWith(root + path.sep)) continue
    if (normalized.split(path.sep).includes('node_modules')) continue
    if (!SUPPORTED_EXTENSIONS.has(path.extname(normalized).toLowerCase())) continue
    const diagnostics = [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile)
    ]
    if (!diagnostics.length) continue
    const entries = diagnostics.map((d) => toEntry(ts, root, d))
    const errors = entries.filter((entry) => entry.severity === 'error').length
    const warnings = entries.length - errors
    totalErrors += errors
    totalWarnings += warnings
    fileSummaries.push({
      file: path.relative(root, normalized).split('\\').join('/'),
      errors,
      warnings,
      sample: entries[0] ? `${entries[0].line ?? '?'}: ${entries[0].message}` : undefined
    })
  }
  fileSummaries.sort((left, right) => right.errors - left.errors || right.warnings - left.warnings)
  return {
    scope: 'project',
    totalErrors,
    totalWarnings,
    errorFiles: fileSummaries.filter((item) => item.errors > 0).length,
    warningFiles: fileSummaries.filter((item) => item.errors === 0).length,
    files: fileSummaries.slice(0, MAX_SUMMARY_FILES),
    truncated: fileSummaries.length > MAX_SUMMARY_FILES,
    hint: '用 path 参数调用本工具可查看单个文件的逐条诊断。'
  }
}
