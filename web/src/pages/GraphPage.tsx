import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ArrowDownLeft,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  Layers,
  Link2,
  LoaderCircle,
  Map as MapIcon,
  Minus,
  Network,
  Plus,
  RotateCcw,
  Search,
  Share2,
} from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { KnowledgeGraphCanvas, graphGroupColor, type GraphCanvasHandle } from '../components/KnowledgeGraphCanvas'
import { PanelEmpty, PanelHeader } from '../components/Panel'
import { PanelResizeHandle } from '../components/PanelResizeHandle'
import { WikiPanorama } from '../components/WikiPanorama'
import {
  fetchEntityEvidence,
  fetchGraph,
  formatCount,
  type EntityEvidence,
  type KgGraphEdge,
  type KgGraphNode,
  type KgGraphPayload,
} from '../features/knowledge/api'
import {
  documentFileUrl,
  fetchDocuments,
  type LibraryDocument,
} from '../features/library/api'
import { usePageTitle } from '../hooks/usePageTitle'
import { useAppStore } from '../store/appStore'
import { loadWikiData, type WikiPage } from '../features/wiki/wikiData'
import { cn } from '../lib/cn'

type Scope = { kind: 'all' } | { kind: 'doc'; code: string }

//: 左栏节点列表的固定行高；虚拟化后可以铺全部节点而不新增大量 DOM。
const NODE_LIST_ROW_HEIGHT = 32
const NODE_LIST_OVERSCAN = 6

const LEFT_MIN = 180
const LEFT_MAX = 380
const RIGHT_MIN = 260
const RIGHT_MAX = 500
const CENTER_MIN = 420
const DEFAULT_LEFT_WIDTH = 236
const DEFAULT_RIGHT_WIDTH = 320

function clampPanelWidth(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

const DOC_STATUS: Record<string, string> = {
  pending: '未处理',
  parsing: '解析中',
  ready: '已建图',
  error: '失败',
}

const DOC_DOT: Record<string, string> = {
  pending: 'bg-muted/45',
  parsing: 'bg-primary',
  ready: 'bg-success',
  error: 'bg-danger',
}

function formatScope(scope: Scope, documents: LibraryDocument[]): string {
  if (scope.kind === 'all') return '全部资料'
  return documents.find((document) => document.code === scope.code)?.file_name ?? '所选资料'
}

function edgeLabel(edge: KgGraphEdge): string {
  return edge.label || '关联'
}

function graphLayoutKey(scope: Scope, graph: KgGraphPayload | null): string {
  if (!graph) return 'empty'
  let hash = 2166136261
  const feed = (value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
  }
  for (const node of graph.nodes) feed(node.id)
  for (const edge of graph.edges) {
    feed(edge.id)
    feed(edge.source)
    feed(edge.target)
  }
  return `${scope.kind}:${scope.kind === 'doc' ? scope.code : 'all'}:${(hash >>> 0).toString(36)}`
}

function VirtualNodeList({
  nodes,
  selectedId,
  degreeById,
  onSelect,
  theme,
}: {
  nodes: KgGraphNode[]
  selectedId: string | null
  degreeById: Map<string, number>
  onSelect: (id: string) => void
  theme: 'light' | 'dark'
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const update = () => setViewportHeight(element.clientHeight)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    element.scrollTop = 0
    setScrollTop(0)
  }, [nodes])

  useEffect(() => {
    const element = containerRef.current
    if (!element || !selectedId) return
    const index = nodes.findIndex((node) => node.id === selectedId)
    if (index < 0) return
    const top = index * NODE_LIST_ROW_HEIGHT
    const bottom = top + NODE_LIST_ROW_HEIGHT
    if (top < element.scrollTop) {
      element.scrollTop = top
    } else if (bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = bottom - element.clientHeight
    }
    setScrollTop(element.scrollTop)
  }, [selectedId, nodes, viewportHeight])

  const start = Math.max(
    0,
    Math.floor(scrollTop / NODE_LIST_ROW_HEIGHT) - NODE_LIST_OVERSCAN,
  )
  const end = Math.min(
    nodes.length,
    Math.ceil((scrollTop + viewportHeight) / NODE_LIST_ROW_HEIGHT) + NODE_LIST_OVERSCAN,
  )
  const visible = nodes.slice(start, end)

  return (
    <div
      ref={containerRef}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 pt-1.5"
    >
      <div style={{ height: start * NODE_LIST_ROW_HEIGHT }} aria-hidden="true" />
      {visible.map((node) => {
        const active = node.id === selectedId
        return (
          <button
            key={node.id}
            type="button"
            onClick={() => onSelect(node.id)}
            title={`${node.label} · ${node.type || '未分类'}`}
            className={cn(
              'flex h-8 w-full items-center gap-2 rounded-[5px] px-2 text-left text-[12px] transition-colors',
              active
                ? 'bg-primary/8 text-primary'
                : 'text-foreground-secondary hover:bg-surface-hover hover:text-foreground',
            )}
          >
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: graphGroupColor(node.type || '未分类', theme) }}
            />
            <span className="min-w-0 flex-1 truncate">{node.label}</span>
            <span className="shrink-0 text-[10px] text-muted">
              {degreeById.get(node.id) ?? 0}
            </span>
          </button>
        )
      })}
      <div
        style={{ height: Math.max(0, nodes.length - end) * NODE_LIST_ROW_HEIGHT }}
        aria-hidden="true"
      />
    </div>
  )
}

export function GraphPage() {
  usePageTitle('知识图谱')
  const [searchParams] = useSearchParams()
  const requestedEntity = searchParams.get('entity')
  const theme = useAppStore((state) => state.theme)
  const [documents, setDocuments] = useState<LibraryDocument[]>([])
  const [docsLoading, setDocsLoading] = useState(true)
  const [docsError, setDocsError] = useState<string | null>(null)
  const [scope, setScope] = useState<Scope>({ kind: 'all' })
  const [graph, setGraph] = useState<KgGraphPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [wikiSelection, setWikiSelection] = useState<WikiPage | null>(null)
  const [selectedEvidence, setSelectedEvidence] = useState<EntityEvidence | null>(null)
  const [evidenceLoading, setEvidenceLoading] = useState(false)
  const [evidenceError, setEvidenceError] = useState<string | null>(null)
  const [showAllEvidence, setShowAllEvidence] = useState(false)
  const [showAllRelations, setShowAllRelations] = useState(false)
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH)
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH)
  const [nodeQuery, setNodeQuery] = useState('')
  const [wikiOpen, setWikiOpen] = useState(false)
  const [wikiCount, setWikiCount] = useState<number | null>(null)
  const [zoom, setZoom] = useState(1)
  const canvasRef = useRef<GraphCanvasHandle | null>(null)

  const loadDocuments = useCallback(async () => {
    setDocsLoading(true)
    try {
      const list = await fetchDocuments('all')
      setDocuments(list)
      setDocsError(null)
    } catch (err) {
      setDocsError(err instanceof Error ? err.message : '资料加载失败')
    } finally {
      setDocsLoading(false)
    }
  }, [])

  const loadGraph = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const code = scope.kind === 'doc' ? scope.code : null
      const payload = await fetchGraph(code, 2000)
      setGraph(payload)
      setSelectedId((current) =>
        current && payload.nodes.some((node) => node.id === current) ? current : null,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : '图谱加载失败')
      setGraph(null)
    } finally {
      setLoading(false)
    }
  }, [scope])

  useEffect(() => {
    void loadDocuments()
  }, [loadDocuments])

  useEffect(() => {
    let cancelled = false
    void loadWikiData()
      .then((data) => {
        if (!cancelled) setWikiCount(data.pages.length)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    setSelectedId(null)
    setWikiOpen(false)
    setWikiSelection(null)
    void loadGraph()
  }, [loadGraph])

  useEffect(() => {
    if (!requestedEntity || !graph) return
    const target =
      graph.nodes.find((node) => node.id === requestedEntity) ??
      graph.nodes.find((node) => node.label === requestedEntity)
    if (!target) return
    setSelectedId(target.id)
    // 大图跳转后重新 fit 整图，避免只聚焦某个节点导致整体视觉偏心。
    const timer = window.setTimeout(() => {
      if (!canvasRef.current) return
      if (graph.nodes.length > 250) {
        canvasRef.current.fit()
      } else {
        canvasRef.current.focus(target.id)
      }
    }, 360)
    return () => window.clearTimeout(timer)
  }, [graph, requestedEntity])

  useEffect(() => {
    if (!documents.some((document) => document.status === 'parsing')) return
    const timer = window.setInterval(() => {
      void loadDocuments()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [documents, loadDocuments])

  useEffect(() => {
    if (!selectedId) {
      setSelectedEvidence(null)
      setEvidenceError(null)
      setEvidenceLoading(false)
      setShowAllEvidence(false)
      setShowAllRelations(false)
      return
    }
    setShowAllEvidence(false)
    setShowAllRelations(false)
    let cancelled = false
    setSelectedEvidence(null)
    setEvidenceLoading(true)
    setEvidenceError(null)
    void fetchEntityEvidence(selectedId)
      .then((evidence) => {
        if (cancelled) return
        setSelectedEvidence(evidence)
      })
      .catch((err) => {
        if (cancelled) return
        setSelectedEvidence(null)
        setEvidenceError(err instanceof Error ? err.message : '证据加载失败')
      })
      .finally(() => {
        if (!cancelled) setEvidenceLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedId])

  const nodeById = useMemo(
    () => new Map((graph?.nodes ?? []).map((node) => [node.id, node])),
    [graph],
  )

  const degreeById = useMemo(() => {
    const map = new Map<string, number>()
    for (const edge of graph?.edges ?? []) {
      map.set(edge.source, (map.get(edge.source) ?? 0) + 1)
      map.set(edge.target, (map.get(edge.target) ?? 0) + 1)
    }
    return map
  }, [graph])

  const graphNodes = useMemo(
    () =>
      (graph?.nodes ?? []).map((node) => ({
        id: node.id,
        label: node.label,
        group: node.type || '未分类',
        description: node.description,
      })),
    [graph],
  )
  const layoutKey = useMemo(() => graphLayoutKey(scope, graph), [graph, scope])

  const graphEdges = useMemo(
    () =>
      (graph?.edges ?? []).map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edgeLabel(edge),
        definition: edge.definition,
        evidence: edge.evidence,
      })),
    [graph],
  )

  const docList = useMemo(() => {
    const rank: Record<string, number> = { ready: 0, parsing: 1, pending: 2, error: 3 }
    return [...documents].sort(
      (a, b) =>
        (rank[a.status] ?? 9) - (rank[b.status] ?? 9) ||
        a.file_name.localeCompare(b.file_name, 'zh-CN'),
    )
  }, [documents])

  const nodeList = useMemo(() => {
    const keyword = nodeQuery.trim().toLowerCase()
    return [...(graph?.nodes ?? [])]
      .filter((node) => {
        if (!keyword) return true
        return (
          node.label.toLowerCase().includes(keyword) ||
          node.type.toLowerCase().includes(keyword)
        )
      })
      .sort((a, b) => {
        const degreeDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0)
        return degreeDiff || a.label.localeCompare(b.label, 'zh-CN')
      })
  }, [graph, nodeQuery, degreeById])

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null
  const selectedRelations = useMemo(() => {
    if (!selectedId || !graph) return []
    return graph.edges
      .filter((edge) => edge.source === selectedId || edge.target === selectedId)
      .map((edge) => {
        const outgoing = edge.source === selectedId
        return {
          edge,
          outgoing,
          other: nodeById.get(outgoing ? edge.target : edge.source)?.label ?? (outgoing ? edge.target : edge.source),
        }
      })
      .sort((a, b) => Number(b.outgoing) - Number(a.outgoing))
  }, [graph, nodeById, selectedId])

  const selectedDegree = selectedId ? degreeById.get(selectedId) ?? 0 : 0
  const scopeLabel = formatScope(scope, documents)
  const activeDoc =
    scope.kind === 'doc' ? documents.find((document) => document.code === scope.code) : null
  const activeDocPending = activeDoc && activeDoc.status !== 'ready'
  const hasNodes = (graph?.nodes.length ?? 0) > 0

  const selectNode = (id: string | null) => {
    setSelectedId(id)
    if (id) {
      window.requestAnimationFrame(() => canvasRef.current?.focus(id))
    }
  }

  const beginResize =
    (side: 'left' | 'right') => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      const startX = event.clientX
      const startWidth = side === 'left' ? leftWidth : rightWidth
      const containerWidth =
        event.currentTarget.parentElement?.parentElement?.clientWidth ?? window.innerWidth
      let latest = startWidth

      const onMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX
        const otherWidth = side === 'left' ? rightWidth : leftWidth
        const maxForSide = Math.max(
          side === 'left' ? LEFT_MIN : RIGHT_MIN,
          Math.min(
            side === 'left' ? LEFT_MAX : RIGHT_MAX,
            containerWidth - otherWidth - CENTER_MIN,
          ),
        )
        latest =
          side === 'left'
            ? clampPanelWidth(startWidth + delta, LEFT_MIN, maxForSide)
            : clampPanelWidth(startWidth - delta, RIGHT_MIN, maxForSide)
        if (side === 'left') setLeftWidth(latest)
        else setRightWidth(latest)
      }

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', cleanup)
        window.removeEventListener('pointercancel', cleanup)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', cleanup)
      window.addEventListener('pointercancel', cleanup)
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">知识图谱</h1>

      <div className="flex min-h-0 flex-1">
        {/* 左栏：上=资料，下=节点，底部=Wiki 全景入口 */}
        <aside
          style={{ width: leftWidth }}
          className="relative hidden shrink-0 flex-col border-r border-border bg-surface lg:flex"
        >
          <PanelResizeHandle
            side="right"
            label="调整资料与节点栏宽度"
            onPointerDown={beginResize('left')}
            onReset={() => setLeftWidth(DEFAULT_LEFT_WIDTH)}
          />
          <section className="flex min-h-0 flex-1 flex-col border-b border-border">
            <div className="flex h-10 shrink-0 items-center gap-2 px-3">
              <FileText size={13} strokeWidth={1.8} className="text-muted" />
              <p className="text-[13px] font-medium text-foreground">资料</p>
              <span className="text-[11px] tabular-nums text-muted">{documents.length}</span>
              {docsLoading ? (
                <LoaderCircle size={12} className="ml-auto animate-spin text-muted" />
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
              <button
                type="button"
                onClick={() => setScope({ kind: 'all' })}
                className={cn(
                  'flex h-8 w-full items-center gap-2 rounded-[5px] px-2 text-left text-[12px] transition-colors',
                  scope.kind === 'all'
                    ? 'bg-primary/8 text-primary'
                    : 'text-foreground-secondary hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <Layers size={13} strokeWidth={1.8} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">全部资料</span>
                <span className="shrink-0 text-[10px] text-muted">融合</span>
              </button>
              {docsError ? (
                <p className="mt-2 px-2 text-[11px] leading-[1.5] text-danger">{docsError}</p>
              ) : null}
              {docList.map((document) => {
                const active = scope.kind === 'doc' && scope.code === document.code
                return (
                  <button
                    key={document.code}
                    type="button"
                    onClick={() => setScope({ kind: 'doc', code: document.code })}
                    title={document.file_name}
                    className={cn(
                      'mt-0.5 flex h-8 w-full items-center gap-2 rounded-[5px] px-2 text-left text-[12px] transition-colors',
                      active
                        ? 'bg-primary/8 text-primary'
                        : 'text-foreground-secondary hover:bg-surface-hover hover:text-foreground',
                    )}
                  >
                    <span
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        DOC_DOT[document.status] ?? 'bg-muted/45',
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">{document.file_name}</span>
                    <span className="shrink-0 text-[10px] text-muted">
                      {DOC_STATUS[document.status] ?? document.status}
                    </span>
                  </button>
                )
              })}
              {!documents.length && !docsLoading ? (
                <p className="px-2 py-3 text-[11px] text-muted">暂无资料</p>
              ) : null}
            </div>
          </section>

          <section className="flex min-h-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center gap-2 px-3">
              <Network size={13} strokeWidth={1.8} className="text-muted" />
              <p className="text-[13px] font-medium text-foreground">节点</p>
              <span className="text-[11px] tabular-nums text-muted">{graphNodes.length}</span>
            </div>
            <div className="relative mx-2 shrink-0">
              <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
              <input
                value={nodeQuery}
                onChange={(event) => setNodeQuery(event.target.value)}
                placeholder="筛选节点"
                className="h-7 w-full rounded-[5px] border border-border bg-background pl-7 pr-2 text-[12px] text-foreground outline-none placeholder:text-muted focus:border-primary/50"
              />
            </div>
            {nodeList.length ? (
              <VirtualNodeList
                nodes={nodeList}
                selectedId={selectedId}
                degreeById={degreeById}
                onSelect={selectNode}
                theme={theme}
              />
            ) : (
              <p className="px-2 py-3 text-[11px] leading-[1.5] text-muted">
                {graphNodes.length ? '没有匹配的节点' : '当前范围暂无节点'}
              </p>
            )}
          </section>

          <button
            type="button"
            onClick={() => {
              setWikiSelection(null)
              setWikiOpen(true)
            }}
            className="flex h-14 shrink-0 items-center gap-2 border-t border-border px-3 text-left text-[13px] text-foreground-secondary transition-colors hover:bg-surface-hover hover:text-foreground"
          >
            <MapIcon size={14} strokeWidth={1.8} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">Wiki 词条图谱</span>
            {wikiCount !== null ? (
              <span className="shrink-0 rounded-full bg-surface-hover px-2 py-0.5 text-[10px] tabular-nums text-muted">
                {wikiCount} 词条
              </span>
            ) : null}
          </button>
        </aside>

        {/* 中栏：图谱画布 */}
        <section className="relative flex min-w-0 flex-1 flex-col bg-background">
          <div aria-hidden="true" className="canvas-grid absolute inset-0" />

          <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-3 p-3">
            <div className="pointer-events-auto flex min-w-0 items-center gap-2">
              <span className="inline-flex h-8 max-w-[280px] items-center gap-1.5 rounded-[7px] border border-border bg-background px-2.5 text-[12px] text-foreground-secondary shadow-sm">
                <Layers size={13} strokeWidth={1.8} className="shrink-0 text-muted" />
                <span className="truncate">{scopeLabel}</span>
              </span>
              {hasNodes ? (
                <span className="hidden text-[13px] tabular-nums text-muted sm:inline">
                  {formatCount(graphNodes.length)} 节点 · {formatCount(graphEdges.length)} 关系
                </span>
              ) : null}
            </div>
            <div className="pointer-events-auto flex items-center gap-0.5 rounded-[7px] border border-border bg-background p-1 shadow-sm">
              <button
                type="button"
                onClick={() => canvasRef.current?.fit()}
                title="重置画布位置"
                aria-label="重置画布位置"
                className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
              >
                <RotateCcw size={13} />
              </button>
              <span className="mx-0.5 h-4 w-px bg-border" />
              <button
                type="button"
                onClick={() => canvasRef.current?.zoomBy(1 / 1.2)}
                title="缩小"
                className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
              >
                <Minus size={14} />
              </button>
              <button type="button" aria-label="缩放至100%" title="缩放至100%"
                onClick={() => canvasRef.current?.zoomTo(1)}
                className="w-10 rounded-[5px] text-center text-[13px] tabular-nums text-muted hover:bg-surface-hover hover:text-foreground">
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => canvasRef.current?.zoomBy(1.2)}
                title="放大"
                className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
              >
                <Plus size={14} />
              </button>
            </div>
          </div>

          {hasNodes && !loading ? (
            <div className="relative min-h-0 flex-1">
              <KnowledgeGraphCanvas
                key={layoutKey}
                ref={canvasRef}
                nodes={graphNodes}
                edges={graphEdges}
                selectedId={selectedId}
                onSelect={setSelectedId}
                onZoomChange={setZoom}
                layoutKey={layoutKey}
                directed
              />
            </div>
          ) : null}

          {loading ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-muted">
              <LoaderCircle size={15} className="animate-spin" />
              加载图谱…
            </div>
          ) : error ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
              <p className="text-[14px] font-medium text-foreground">图谱加载失败</p>
              <p className="max-w-[360px] text-[12px] leading-[1.5] text-muted">{error}</p>
              <button
                type="button"
                onClick={() => void loadGraph()}
                className="mt-1 inline-flex h-8 items-center rounded-[6px] border border-border-strong bg-background px-3 text-[12px] text-foreground hover:bg-surface-hover"
              >
                重试
              </button>
            </div>
          ) : !hasNodes ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
              <span className="grid size-10 place-items-center rounded-[11px] border border-border bg-background text-muted">
                {activeDocPending ? <FileText size={19} strokeWidth={1.7} /> : <Share2 size={19} strokeWidth={1.7} />}
              </span>
              <h2 className="text-[15px] font-medium text-foreground">
                {activeDoc?.status === 'parsing'
                  ? '正在生成图谱'
                  : activeDocPending
                    ? '该资料尚未生成图谱'
                    : '还没有知识图谱'}
              </h2>
              <p className="text-[13px] text-muted">
                {activeDocPending
                  ? activeDoc?.status === 'parsing'
                    ? `${activeDoc.file_name}正在解析，完成后刷新即可查看。`
                    : activeDoc?.status === 'error'
                      ? `${activeDoc.file_name}解析失败，请在文档库重试。`
                      : `${activeDoc?.file_name ?? '该资料'}尚未解析，请先在文档库开始解析。`
                  : '资料解析建图后在此显示'}
              </p>
              <Link
                to="/library"
                className="mt-1 inline-flex h-9 items-center rounded-field border border-border-strong bg-background px-3.5 text-[13px] font-medium text-foreground transition-colors duration-150 ease-apple hover:bg-surface-hover"
              >
                去文档库查看
              </Link>
            </div>
          ) : null}

          <WikiPanorama
            open={wikiOpen}
            onClose={() => {
              setWikiOpen(false)
              setWikiSelection(null)
            }}
            onSelectPage={setWikiSelection}
          />
        </section>

        {/* 右栏：节点详情 */}
        <aside
          style={{ width: rightWidth }}
          className="relative hidden shrink-0 flex-col border-l border-border bg-surface xl:flex"
        >
          <PanelResizeHandle
            side="left"
            label="调整节点详情栏宽度"
            onPointerDown={beginResize('right')}
            onReset={() => setRightWidth(DEFAULT_RIGHT_WIDTH)}
          />
          <PanelHeader title={wikiSelection ? 'Wiki 词条' : '节点详情'} />
          {wikiSelection ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div className="border-b border-border px-4 pb-4 pt-4">
                <h2 className="break-words text-[18px] font-semibold leading-[1.35] text-foreground">
                  {wikiSelection.display_title_zh}
                </h2>
                <p className="mt-0.5 break-words text-[11px] text-muted">{wikiSelection.title}</p>
                {wikiSelection.aliases.length ? (
                  <p className="mt-2 line-clamp-2 text-[11px] leading-[1.5] text-muted">
                    别名：{wikiSelection.aliases.join(' / ')}
                  </p>
                ) : null}
                <p className="mt-3 text-[13px] leading-[1.7] text-foreground-secondary">
                  {wikiSelection.summary}
                </p>
              </div>
              <div className="px-4 py-3">
                <a
                  href={wikiSelection.canonical_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-9 items-center gap-1.5 rounded-field border border-border-strong bg-background px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-surface-hover"
                >
                  在 Wikipedia 查看
                  <ExternalLink size={12} />
                </a>
              </div>
            </div>
          ) : selectedNode ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div className="border-b border-border px-4 pb-4 pt-4">
                <div className="flex items-center gap-1.5">
                  <span
                    className="size-2 rounded-full"
                    style={{ backgroundColor: graphGroupColor(selectedNode.type || '未分类', theme) }}
                  />
                  <span className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted">
                    {selectedNode.type || '未分类'}
                  </span>
                </div>
                <h2 className="mt-2 break-words text-[18px] font-semibold leading-[1.35] text-foreground">
                  {selectedNode.label}
                </h2>
                {selectedNode.description ? (
                  <p className="mt-2 line-clamp-4 text-[13px] leading-[1.65] text-foreground-secondary">
                    {selectedNode.description}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-muted">
                  <span className="rounded-full border border-border bg-background px-2 py-0.5">
                    {selectedDegree} 条关系
                  </span>
                  <span className="rounded-full border border-border bg-background px-2 py-0.5">
                    {selectedRelations.length} 个邻居
                  </span>
                  {selectedEvidence ? (
                    <span className="rounded-full border border-border bg-background px-2 py-0.5">
                      {selectedEvidence.documents.length} 份来源
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="border-b border-border px-4 py-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <BookOpen size={14} className="text-muted" />
                    <p className="text-[12px] font-medium text-foreground">来源证据</p>
                  </div>
                  {selectedEvidence ? (
                    <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[10px] tabular-nums text-muted">
                      {selectedEvidence.facts.length} 条
                    </span>
                  ) : null}
                </div>
                {evidenceLoading ? (
                  <p className="mt-2 text-[11px] text-muted">加载证据…</p>
                ) : evidenceError ? (
                  <p className="mt-2 text-[11px] text-danger">{evidenceError}</p>
                ) : selectedEvidence ? (
                  <div className="mt-2 space-y-2">
                    {selectedEvidence.documents.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {(showAllEvidence
                          ? selectedEvidence.documents
                          : selectedEvidence.documents.slice(0, 3)
                        ).map((document) => (
                          <a
                            key={document.code}
                            href={documentFileUrl(document.code)}
                            target="_blank"
                            rel="noreferrer"
                            title={document.file_name}
                            className="max-w-full truncate rounded-full border border-border bg-background px-2 py-1 text-[10px] text-foreground-secondary hover:border-primary/35 hover:text-primary"
                          >
                            {document.file_name}
                          </a>
                        ))}
                        {!showAllEvidence && selectedEvidence.documents.length > 3 ? (
                          <span className="px-1 py-1 text-[10px] text-muted">
                            +{selectedEvidence.documents.length - 3}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {selectedEvidence.facts.length ? (
                      <div className="space-y-1.5">
                        {(showAllEvidence
                          ? selectedEvidence.facts
                          : selectedEvidence.facts.slice(0, 4)
                        ).map((fact) => {
                          const isPdf = fact.document_name.toLowerCase().endsWith('.pdf')
                          const href =
                            isPdf && fact.page > 0
                              ? `${documentFileUrl(fact.document_code)}#page=${fact.page}`
                              : documentFileUrl(fact.document_code)
                          return (
                            <a
                              key={fact.atomic_id}
                              href={href}
                              target="_blank"
                              rel="noreferrer"
                              className="block rounded-[7px] border border-border/70 bg-background px-2.5 py-2 text-[11px] leading-[1.5] text-foreground-secondary hover:border-primary/30 hover:bg-surface-hover/40 hover:text-foreground"
                            >
                              <span className="line-clamp-3">{fact.fact}</span>
                              <span className="mt-1 block truncate text-[10px] text-muted">
                                {fact.document_name} · {fact.source}
                              </span>
                            </a>
                          )
                        })}
                        {selectedEvidence.facts.length > 4 ? (
                          <button
                            type="button"
                            aria-expanded={showAllEvidence}
                            onClick={() => setShowAllEvidence((current) => !current)}
                            className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                          >
                            {showAllEvidence ? (
                              <>
                                <ChevronUp size={12} /> 收起证据
                              </>
                            ) : (
                              <>
                                <ChevronDown size={12} /> 展开全部 {selectedEvidence.facts.length} 条证据
                              </>
                            )}
                          </button>
                        ) : null}
                      </div>
                    ) : (
                      <p className="text-[11px] text-muted">暂无来源证据</p>
                    )}
                  </div>
                ) : null}
              </div>

              <div className="px-4 py-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Link2 size={14} className="text-muted" />
                    <p className="text-[12px] font-medium text-foreground">关联节点</p>
                  </div>
                  <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[10px] tabular-nums text-muted">
                    {selectedRelations.length}
                  </span>
                </div>
                {selectedRelations.length ? (
                  <>
                    <div className="mt-1 divide-y divide-border/60">
                      {(showAllRelations
                        ? selectedRelations
                        : selectedRelations.slice(0, 8)
                      ).map((item) => (
                        <button
                          key={item.edge.id}
                          type="button"
                          onClick={() => selectNode(
                            item.outgoing ? item.edge.target : item.edge.source,
                          )}
                          title={`查看 ${item.other}`}
                          aria-label={`查看关联节点 ${item.other}`}
                          className="group -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-start gap-2 rounded-[6px] px-2 py-2 text-left text-[12px] transition-colors hover:bg-surface-hover hover:text-primary"
                        >
                          {item.outgoing ? (
                            <ArrowUpRight size={13} className="mt-0.5 shrink-0 text-muted" />
                          ) : (
                            <ArrowDownLeft size={13} className="mt-0.5 shrink-0 text-muted" />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-foreground group-hover:text-primary">{item.other}</span>
                            <span className="mt-0.5 block truncate text-[11px] text-muted">
                              {item.edge.label || '关联'}
                              {item.edge.evidence ? ` · ${item.edge.evidence} 条证据` : ''}
                            </span>
                            {item.edge.definition && item.edge.definition !== item.edge.label ? (
                              <span className="mt-0.5 block text-[11px] leading-[1.45] text-muted/90">
                                {item.edge.definition}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      ))}
                    </div>
                    {selectedRelations.length > 8 ? (
                      <button
                        type="button"
                        aria-expanded={showAllRelations}
                        onClick={() => setShowAllRelations((current) => !current)}
                        className="mt-2 inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                      >
                        {showAllRelations ? (
                          <>
                            <ChevronUp size={12} /> 收起关联节点
                          </>
                        ) : (
                          <>
                            <ChevronDown size={12} /> 展开全部 {selectedRelations.length} 个关联节点
                          </>
                        )}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <p className="mt-3 text-[12px] text-muted">暂无关联关系</p>
                )}
              </div>
            </div>
          ) : (
            <PanelEmpty
              icon={Network}
              title="未选择节点"
              description="点击画布或左侧节点查看关系。"
            />
          )}
        </aside>
      </div>
    </div>
  )
}
