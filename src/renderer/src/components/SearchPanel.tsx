import { useState } from 'react'
import { FileSearch, LoaderCircle, Search } from 'lucide-react'
import type { SearchResult } from '../../../shared/types'
import { useAppStore } from '../store'

export function SearchPanel({
  onOpenFile
}: {
  onOpenFile: (path: string, line?: number) => Promise<void>
}): React.JSX.Element {
  const workspaceRoot = useAppStore((state) => state.workspaceRoot)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [searching, setSearching] = useState(false)

  const search = async (): Promise<void> => {
    // 只搜索当前选中的 CWD（活动工作区），而不是全部已添加项目。
    if (!query.trim() || !workspaceRoot) return
    setSearching(true)
    try {
      setResults(await window.localAgent.files.search(workspaceRoot, query.trim()))
    } catch (error) {
      // 主进程会在新的检索发起时取消上一次，被覆盖的那次不该再冒泡成报错。
      if (!/取消/.test(error instanceof Error ? error.message : String(error))) throw error
    } finally {
      setSearching(false)
    }
  }

  return (
    <section className="search-panel">
      <header className="panel-header">
        <div>
          <div className="eyebrow">工作区</div>
          <h2>全文搜索</h2>
        </div>
      </header>
      <div className="search-box">
        <Search size={16} />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void search()
          }}
          placeholder={workspaceRoot ? '关键词；a | b 为或，a & b 为且' : '请先打开工作区'}
          disabled={!workspaceRoot}
        />
        <button onClick={() => void search()} disabled={searching || !workspaceRoot}>
          {searching ? <LoaderCircle size={15} className="spin" /> : '搜索'}
        </button>
      </div>
      <div className="search-summary">
        {results.length ? `找到 ${results.length} 处结果` : '支持 | 或查询、& 且查询，输入后按回车'}
      </div>
      <div className="search-results">
        {results.map((result, index) => (
          <button
            key={`${result.path}-${result.line}-${index}`}
            className="search-result"
            onClick={() => void onOpenFile(result.path, result.line)}
          >
            <FileSearch size={15} />
            <div>
              <strong>{result.path.split(/[\\/]/).pop()}</strong>
              <small>
                {result.path
                  .replace(`${workspaceRoot}\\`, '')
                  .replace(`${workspaceRoot}/`, '')}:${result.line}
              </small>
              <p>{result.preview}</p>
            </div>
          </button>
        ))}
      </div>
    </section>
  )
}
