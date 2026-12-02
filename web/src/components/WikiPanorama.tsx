import { useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, LoaderCircle, Map as MapIcon, Minus, Plus, X } from 'lucide-react'
import {
  buildWikiGraph,
  loadWikiData,
  type WikiGraphEdge,
  type WikiGraphNode,
  type WikiPage,
} from '../features/wiki/wikiData'
import {
  KnowledgeGraphCanvas,
  type GraphCanvasHandle,
} from './KnowledgeGraphCanvas'
import { cn } from '../lib/cn'

export function WikiPanorama({
  open,
  onClose,
  onSelectPage,
}: {
  open: boolean
  onClose: () => void
  onSelectPage?: (page: WikiPage | null) => void
}) {
  const [nodes, setNodes] = useState<WikiGraphNode[]>([])
  const [edges, setEdges] = useState<WikiGraphEdge[]>([])
  const [pages, setPages] = useState<WikiPage[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const canvasRef = useRef<GraphCanvasHandle | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    loadWikiData()
      .then((data) => {
        if (cancelled) return
        const graph = buildWikiGraph(data)
        setPages(data.pages)
        setNodes(graph.nodes)
        setEdges(graph.edges)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Wiki 数据加载失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!open) {
      setSelectedId(null)
      onSelectPage?.(null)
    }
  }, [open, onSelectPage])

  const pageById = useMemo(() => new Map(pages.map((page) => [page.id, page])), [pages])
  const selectedPage = selectedId ? pageById.get(selectedId) ?? null : null

  const selectPage = (id: string | null) => {
    setSelectedId(id)
    onSelectPage?.(id ? pageById.get(id) ?? null : null)
  }

  if (!open) return null

  return (
    <div className="absolute inset-0 z-30 flex flex-col bg-background">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <MapIcon size={14} strokeWidth={1.8} className="shrink-0 text-muted" />
        <p className="text-[13px] font-medium text-foreground">Wiki 词条图谱</p>
        <span className="text-[11px] text-muted">
          {pages.length} 词条 · {edges.length} 组链接
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => canvasRef.current?.zoomBy(1 / 1.2)}
            title="缩小"
            className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
          >
            <Minus size={14} />
          </button>
          <span className="w-10 text-center text-[13px] tabular-nums text-muted">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => canvasRef.current?.zoomBy(1.2)}
            title="放大"
            className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            onClick={() => canvasRef.current?.fit()}
            title="适配视图"
            className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
          >
            <Maximize2Icon />
          </button>
          <span className="mx-1 h-4 w-px bg-border" />
          <button
            type="button"
            onClick={onClose}
            title="关闭 (Esc)"
            className="grid size-7 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div aria-hidden="true" className="canvas-grid absolute inset-0" />
        {loading ? (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-muted">
            <LoaderCircle size={14} className="animate-spin" />
            加载词条…
          </div>
        ) : error ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
            <p className="text-[13px] text-foreground">词条全景图加载失败</p>
            <p className="max-w-[360px] text-[12px] text-muted">{error}</p>
            <button
              type="button"
              onClick={() => {
                setLoading(true)
                setError(null)
                loadWikiData()
                  .then((data) => {
                    const graph = buildWikiGraph(data)
                    setPages(data.pages)
                    setNodes(graph.nodes)
                    setEdges(graph.edges)
                  })
                  .catch((err) =>
                    setError(err instanceof Error ? err.message : 'Wiki 数据加载失败'),
                  )
                  .finally(() => setLoading(false))
              }}
              className="mt-1 rounded-[6px] border border-border-strong px-2.5 py-1 text-[12px] text-foreground hover:bg-surface-hover"
            >
              重试
            </button>
          </div>
        ) : (
          <>
            <KnowledgeGraphCanvas
              ref={canvasRef}
              nodes={nodes}
              edges={edges}
              selectedId={selectedId}
              onSelect={selectPage}
              onZoomChange={setZoom}
              directed={false}
              emptyText="暂无词条"
            />
            {selectedPage ? (
              <div
                className={cn(
                  'absolute bottom-4 left-4 w-[310px] max-w-[calc(100%-2rem)] rounded-[10px] border border-border bg-surface/95 p-3 shadow-lg backdrop-blur-sm',
                  onSelectPage && 'xl:hidden',
                )}
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-medium text-foreground">
                      {selectedPage.display_title_zh}
                    </p>
                    <p className="mt-0.5 truncate text-[11px] text-muted">
                      {selectedPage.title}
                    </p>
                  </div>
                </div>
                <p className="mt-2 line-clamp-4 text-[11px] leading-[1.6] text-foreground-secondary">
                  {selectedPage.summary}
                </p>
                <div className="mt-2 flex items-center justify-end">
                  <a
                    href={selectedPage.canonical_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                  >
                    Wikipedia
                    <ExternalLink size={11} />
                  </a>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

function Maximize2Icon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  )
}
