import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  FileText,
  FolderOpen,
  HelpCircle,
  Home,
  Loader2,
  MessageSquare,
  Moon,
  Search,
  Share2,
  Sun,
  SunMoon,
  X,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '../lib/cn'
import { useAppStore } from '../store/appStore'

interface DocItem {
  code: string
  file_name: string
  pages: number
  atomic_count: number
}

interface NodeItem {
  id: string
  label: string
  type: string
}

interface FunctionItem {
  id: string
  label: string
  hint: string
  icon: LucideIcon
  action: () => void
}

type Result =
  | { kind: 'function'; key: string; label: string; hint: string; icon: LucideIcon; action: () => void }
  | { kind: 'document'; key: string; label: string; hint: string; icon: LucideIcon; action: () => void }
  | { kind: 'node'; key: string; label: string; hint: string; icon: LucideIcon; action: () => void }

const MAX_PER_GROUP = 5

let docsCache: DocItem[] | null = null
let nodesCache: NodeItem[] | null = null

async function loadDocs(): Promise<DocItem[]> {
  if (docsCache) return docsCache
  const res = await fetch('/api/kg/stats')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { documents?: DocItem[] }
  docsCache = data.documents ?? []
  return docsCache
}

async function loadNodes(): Promise<NodeItem[]> {
  if (nodesCache) return nodesCache
  const res = await fetch('/api/kg/graph?scope=all&limit=600')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { nodes?: NodeItem[] }
  nodesCache = data.nodes ?? []
  return nodesCache
}

export function GlobalSearch() {
  const navigate = useNavigate()
  const themeMode = useAppStore((state) => state.themeMode)
  const cycleTheme = useAppStore((state) => state.cycleTheme)

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [docs, setDocs] = useState<DocItem[]>([])
  const [nodes, setNodes] = useState<NodeItem[]>([])
  const [loading, setLoading] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        inputRef.current?.focus()
        setOpen(true)
      }
      if (event.key === 'Escape') {
        setOpen(false)
        inputRef.current?.blur()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    Promise.all([loadDocs(), loadNodes()])
      .then(([docList, nodeList]) => {
        if (cancelled) return
        setDocs(docList)
        setNodes(nodeList)
      })
      .catch(() => {
        /* 搜索数据不可用时只保留功能结果 */
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const functions: FunctionItem[] = useMemo(() => {
    const themeModeLabel =
      themeMode === 'light' ? '浅色' : themeMode === 'dark' ? '深色' : '跟随系统'
    const ThemeModeIcon = themeMode === 'light' ? Sun : themeMode === 'dark' ? Moon : SunMoon

    return [
      { id: 'home', label: '首页', hint: '回到首页', icon: Home, action: () => navigate('/') },
      { id: 'ask', label: '智能问答和风险研判', hint: '查依据、判事件', icon: MessageSquare, action: () => navigate('/ask') },
      { id: 'graph', label: '知识图谱探索', hint: '按实体浏览关系', icon: Share2, action: () => navigate('/graph') },
      { id: 'library', label: '文档知识库', hint: '资料与建图状态', icon: FolderOpen, action: () => navigate('/library') },
      { id: 'help', label: '使用指南', hint: '示例与快捷键', icon: HelpCircle, action: () => navigate('/help') },
      {
        id: 'theme',
        label: `外观：${themeModeLabel}`,
        hint: '点击切换 跟随系统 / 浅色 / 深色',
        icon: ThemeModeIcon,
        action: cycleTheme,
      },
    ]
  }, [navigate, cycleTheme, themeMode])

  const results: Result[] = useMemo(() => {
    const q = query.trim().toLowerCase()
    const fnMatches = (q ? functions.filter((item) => `${item.label}${item.hint}`.toLowerCase().includes(q)) : functions.slice(0, 4)).slice(0, 4)

    const docMatches: Result[] = q
      ? docs
          .filter((doc) => `${doc.file_name} ${doc.code}`.toLowerCase().includes(q))
          .slice(0, MAX_PER_GROUP)
          .map((doc) => ({
            kind: 'document',
            key: `doc-${doc.code}`,
            label: doc.file_name,
            hint: `${doc.pages} 页 · ${doc.atomic_count} 条知识`,
            icon: FileText,
            action: () => navigate(`/library?doc=${encodeURIComponent(doc.code)}`),
          }))
      : []

    const nodeMatches: Result[] = q
      ? nodes
          .filter((node) => `${node.label} ${node.type}`.toLowerCase().includes(q))
          .slice(0, MAX_PER_GROUP)
          .map((node) => ({
            kind: 'node',
            key: `node-${node.id}`,
            label: node.label,
            hint: node.type,
            icon: Share2,
            action: () => navigate(`/graph?focus=${encodeURIComponent(node.label)}`),
          }))
      : []

    return [
      ...fnMatches.map((item) => ({
        kind: 'function' as const,
        key: `fn-${item.id}`,
        label: item.label,
        hint: item.hint,
        icon: item.icon,
        action: item.action,
      })),
      ...docMatches,
      ...nodeMatches,
    ]
  }, [docs, functions, navigate, nodes, query])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  useEffect(() => {
    const active = document.getElementById(`gs-result-${activeIndex}`)
    active?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const choose = (result: Result) => {
    result.action()
    setOpen(false)
    setQuery('')
  }

  const total = results.length

  return (
    <div ref={rootRef} className="relative w-full max-w-[380px]">
      <div className="relative">
        <Search
          size={15}
          strokeWidth={1.8}
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
        />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (total > 0) setActiveIndex((index) => (index + 1) % total)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (total > 0) setActiveIndex((index) => (index - 1 + total) % total)
            } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              const result = results[activeIndex]
              if (result) choose(result)
            }
          }}
          placeholder="搜索文档、图谱节点或功能"
          role="combobox"
          aria-expanded={open}
          aria-controls="gs-results"
          aria-autocomplete="list"
          className={cn(
            'h-10 w-full rounded-[8px] border border-border bg-surface pl-9 text-[15px] text-foreground outline-none transition-[border-color,background-color] duration-150 ease-apple placeholder:text-muted hover:bg-surface-hover focus:border-primary/60 focus:bg-background',
            query ? 'pr-9' : 'pr-3.5',
          )}
        />
        {query ? (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
            aria-label="清空搜索"
            className="absolute right-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-muted transition-colors duration-150 hover:bg-surface-hover hover:text-foreground"
          >
            <X size={15} strokeWidth={2} />
          </button>
        ) : null}
      </div>

      {open ? (
        <div className="absolute left-0 right-0 top-[calc(100%+8px)] z-50 overflow-hidden rounded-[16px] border border-border bg-background shadow-md">
          <div id="gs-results" role="listbox" className="max-h-[420px] overflow-y-auto py-1.5">
            {loading && total === 0 ? (
              <div className="flex items-center gap-2 px-4 py-3 text-[14px] text-muted">
                <Loader2 size={14} className="animate-spin" />
                正在读取图谱数据…
              </div>
            ) : null}

            {!loading && query && total === 0 ? (
              <div className="px-4 py-6 text-center text-[14px] text-muted">
                没有找到「{query}」相关结果
              </div>
            ) : null}

            {results.map((result, index) => {
              const Icon = result.icon
              const groupLabel =
                result.kind === 'function' ? '功能' : result.kind === 'document' ? '文档' : '图谱节点'
              const previous = results[index - 1]
              const showGroupLabel = !previous || previous.kind !== result.kind

              return (
                <div key={result.key}>
                  {showGroupLabel ? (
                    <div className="px-4 pb-1 pt-2 text-[12px] text-muted">{groupLabel}</div>
                  ) : null}
                  <button
                    id={`gs-result-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => choose(result)}
                    className={cn(
                      'flex h-10 w-full items-center gap-3 px-4 text-left text-[14px] transition-colors duration-100',
                      index === activeIndex ? 'bg-surface-hover text-foreground' : 'text-foreground-secondary hover:bg-surface-hover hover:text-foreground',
                    )}
                  >
                    <Icon size={16} strokeWidth={1.7} className="shrink-0 text-muted" />
                    <span className="truncate">{result.label}</span>
                    <span className="ml-auto shrink-0 text-[12px] text-muted">{result.hint}</span>
                    <ArrowRight size={14} className="shrink-0 text-muted" />
                  </button>
                </div>
              )
            })}
          </div>
          <div className="flex items-center justify-between border-t border-border px-4 py-2 text-[12px] text-muted">
            <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
            <span>文档名称 / 节点名 / 功能</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}
