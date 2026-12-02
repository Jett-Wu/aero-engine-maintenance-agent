import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import type { EdgeData, Graph as G6Graph, GraphData, NodeData } from '@antv/g6'
import { useAppStore } from '../store/appStore'

export interface CanvasGraphNode {
  id: string
  label: string
  group: string
  description?: string
  colorKey?: string
}

export interface CanvasGraphEdge {
  id: string
  source: string
  target: string
  label: string
  definition?: string
  evidence?: number
}

export interface GraphCanvasHandle {
  fit: () => void
  zoomBy: (ratio: number) => void
  zoomTo: (scale: number) => void
  focus: (id: string) => void
}

interface KnowledgeGraphCanvasProps {
  nodes: CanvasGraphNode[]
  edges: CanvasGraphEdge[]
  selectedId: string | null
  onSelect: (id: string | null) => void
  onActivate?: (id: string) => void
  onZoomChange?: (zoom: number) => void
  directed?: boolean
  groupColors?: Record<string, string>
  emptyText?: string
  layoutKey?: string
}

type CachedPosition = [number, number]

function readCachedPositions(
  key: string | undefined,
  nodes: CanvasGraphNode[],
): Record<string, CachedPosition> | null {
  if (!key) return null
  try {
    const raw = window.sessionStorage.getItem(`aero-engine-maintenance-agent:graph-layout:v1:${key}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, CachedPosition>
    if (nodes.every((node) => Array.isArray(parsed[node.id]))) return parsed
  } catch {
    // sessionStorage 不可用或缓存损坏时回退力导布局
  }
  return null
}

function writeCachedPositions(
  key: string | undefined,
  graph: G6Graph,
  nodes: CanvasGraphNode[],
): void {
  if (!key) return
  try {
    const positions: Record<string, CachedPosition> = {}
    for (const node of nodes) {
      const point = graph.getElementPosition(node.id) as unknown as [number, number]
      if (point) positions[node.id] = [Number(point[0]), Number(point[1])]
    }
    if (Object.keys(positions).length === nodes.length) {
      window.sessionStorage.setItem(
        `aero-engine-maintenance-agent:graph-layout:v1:${key}`,
        JSON.stringify(positions),
      )
    }
  } catch {
    // 缓存失败不影响正常渲染
  }
}

const PALETTE = {
  light: [
    '#4f83c5',
    '#3c9d94',
    '#9875c6',
    '#c28a42',
    '#be6f8e',
    '#8294a6',
    '#5b8fa6',
    '#7c8f5a',
  ],
  dark: [
    '#699dda',
    '#54b8a8',
    '#aa91df',
    '#d7a45f',
    '#da86a1',
    '#a1b0c0',
    '#7fa8c2',
    '#a3b57a',
  ],
} as const

//: 大图只给高度数节点直接画标签，其余靠 hover tooltip，避免 1000+ 标签拖慢缩放/拖动画布。
const MAX_NODE_LABELS = 220

function colorOf(
  group: string,
  theme: 'light' | 'dark',
  custom?: Record<string, string>,
): string {
  const key = group.trim().toLowerCase()
  if (custom?.[group]) return custom[group]
  if (custom?.[key]) return custom[key]
  let hash = 0
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0
  }
  return PALETTE[theme][hash % PALETTE[theme].length]
}

export function graphGroupColor(
  group: string,
  theme: 'light' | 'dark' = 'light',
  custom?: Record<string, string>,
): string {
  return colorOf(group, theme, custom)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

let tooltipStyleInjected = false

function injectTooltipStyle(): void {
  if (tooltipStyleInjected || typeof document === 'undefined') return
  tooltipStyleInjected = true
  const style = document.createElement('style')
  style.textContent = `
    .g6-component-tooltip,
    .knowledge-graph-canvas .tooltip {
      border: 1px solid rgba(120,130,150,0.24) !important;
      border-radius: 8px !important;
      background: rgba(20,24,30,0.94) !important;
      color: #e6e9ef !important;
      box-shadow: 0 6px 20px rgba(0,0,0,0.28) !important;
      padding: 8px 10px !important;
      font-size: 12px !important;
      line-height: 1.5 !important;
    }
    html[data-theme='light'] .g6-component-tooltip,
    html[data-theme='light'] .knowledge-graph-canvas .tooltip {
      border-color: rgba(100,116,139,0.22) !important;
      background: rgba(255,255,255,0.97) !important;
      color: #1e293b !important;
      box-shadow: 0 8px 24px rgba(15,23,42,0.14) !important;
    }
  `
  document.head.appendChild(style)
}

export const KnowledgeGraphCanvas = forwardRef<GraphCanvasHandle, KnowledgeGraphCanvasProps>(
  function KnowledgeGraphCanvas(
    {
      nodes,
      edges,
      selectedId,
      onSelect,
      onActivate,
      onZoomChange,
      directed = true,
      groupColors,
      emptyText = '暂无可视化数据',
      layoutKey,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null)
    const graphRef = useRef<G6Graph | null>(null)
    const cachedPositionsRef = useRef<Record<string, CachedPosition> | null>(null)
    const latestRef = useRef({ nodes, edges, selectedId, onSelect, onActivate, onZoomChange })
    latestRef.current = { nodes, edges, selectedId, onSelect, onActivate, onZoomChange }
    const selectionRef = useRef<{ nodes: Set<string>; edges: Set<string> }>({
      nodes: new Set(),
      edges: new Set(),
    })
    const [ready, setReady] = useState(false)
    const [rendered, setRendered] = useState(false)
    const theme = useAppStore((state) => state.theme)

    const fit = () => {
      const graph = graphRef.current
      if (!graph) return
      void graph
        .fitView({ when: 'always', direction: 'both' }, { duration: 120 })
        .then(() => latestRef.current.onZoomChange?.(graph.getZoom()))
        .catch(() => undefined)
    }

    const zoomTo = (scale: number) => {
      const graph = graphRef.current
      if (!graph) return
      void graph.zoomTo(Math.min(3, Math.max(0.2, scale)), { duration: 350 })
        .then(() => latestRef.current.onZoomChange?.(graph.getZoom()))
        .catch(() => undefined)
    }

    const zoomBy = (ratio: number) => {
      const graph = graphRef.current
      if (!graph) return
      const next = Math.min(3, Math.max(0.2, graph.getZoom() * ratio))
      void graph
        .zoomTo(next, { duration: 100 })
        .then(() => latestRef.current.onZoomChange?.(graph.getZoom()))
        .catch(() => undefined)
    }

    const focus = (id: string) => {
      const graph = graphRef.current
      if (!graph) return
      void graph
        .focusElement(id, { duration: 180 })
        .then(() => latestRef.current.onZoomChange?.(graph.getZoom()))
        .catch(() => undefined)
    }

    useImperativeHandle(ref, () => ({ fit, zoomBy, zoomTo, focus }), [])

    useEffect(() => {
      injectTooltipStyle()
      const container = containerRef.current
      if (!container) return
      let disposed = false
      let resizeObserver: ResizeObserver | null = null

      void (async () => {
        const mod = await import('@antv/g6')
        if (disposed || !containerRef.current) return

        const width = Math.max(1, container.clientWidth)
        const height = Math.max(1, container.clientHeight)
        const cachedPositions = readCachedPositions(layoutKey, nodes)
        cachedPositionsRef.current = cachedPositions
        const graph = new mod.Graph({
          container,
          width,
          height,
          autoResize: true,
          devicePixelRatio: Math.min(window.devicePixelRatio, 1.5),
          animation: false,
          background: 'transparent',
          padding: [32, 32, 32, 32],
          zoomRange: [0.2, 3],
          layout: cachedPositions
            ? undefined
            : {
                type: 'force',
                animate: false,
                linkDistance: 92,
                gravity: 18,
                factor: 0.55,
                preventOverlap: true,
                collide: { radius: 42, strength: 0.9, iterations: 1 },
                maxIteration: 80,
              },
          node: {
            style: {
              stroke: theme === 'dark' ? '#ffffff' : 'rgba(15,23,42,0.14)',
              lineWidth: 1.5,
              halo: false,
              opacity: 1,
              cursor: 'pointer',
            },
            state: {
              selected: {
                lineWidth: 3,
                stroke: '#2698ba',
                halo: true,
                haloFill: '#2698ba',
                haloLineWidth: 0,
                haloOpacity: 0.16,
                labelFontWeight: 600,
                labelFill: theme === 'dark' ? '#e6e9ef' : '#1e293b',
              },
              neighbor: {
                lineWidth: 2,
                stroke: '#2698ba',
                labelFontWeight: 500,
                labelFill: theme === 'dark' ? '#d7dce5' : '#334155',
              },
              dim: {
                opacity: 0.22,
                labelOpacity: 0.25,
              },
            },
          },
          edge: {
            style: {
              endArrow: directed,
              endArrowSize: 5,
              opacity: 0.9,
              labelText: '',
              labelFontSize: 10,
              labelFill: theme === 'dark' ? '#94a3b8' : '#64748b',
              labelBackground: true,
              labelBackgroundFill: theme === 'dark' ? '#14181e' : '#f8fafc',
              labelBackgroundOpacity: 0.88,
              labelPadding: [1, 3],
              cursor: 'pointer',
            },
            state: {
              active: { stroke: '#2698ba', lineWidth: 1.8, opacity: 1 },
              dim: { opacity: 0.12 },
            },
          },
          behaviors: [
            { type: 'drag-canvas', animation: false },
            { type: 'zoom-canvas', sensitivity: 0.16, animation: false },
            'drag-element',
            { type: 'optimize-viewport-transform', debounce: 120 },
          ],
          plugins: [
            {
              type: 'tooltip',
              trigger: 'hover',
              enable: (event: { targetType?: string }) =>
                event.targetType === 'node' || event.targetType === 'edge',
              getContent: (_event: unknown, items: { id?: unknown }[]) => {
                const id = items[0]?.id
                if (id === undefined) return ''
                const node = latestRef.current.nodes.find((item) => item.id === String(id))
                if (node) {
                  const degree = latestRef.current.edges.filter(
                    (edge) => edge.source === node.id || edge.target === node.id,
                  ).length
                  return `<div style="max-width:260px">
                    <div style="font-weight:600">${escapeHtml(node.label)}</div>
                    <div style="opacity:0.65;margin-top:2px">${escapeHtml(node.group || '未标注类型')}</div>
                    ${node.description ? `<div style="opacity:0.65;margin-top:3px">${escapeHtml(node.description)}</div>` : ''}
                    <div style="opacity:0.5;margin-top:3px">${degree} 条关系</div>
                  </div>`
                }
                const edge = latestRef.current.edges.find((item) => item.id === String(id))
                if (!edge) return ''
                const from = latestRef.current.nodes.find((item) => item.id === edge.source)
                const to = latestRef.current.nodes.find((item) => item.id === edge.target)
                return `<div style="max-width:280px">
                  <div style="font-weight:600">${escapeHtml(from?.label ?? edge.source)} → ${escapeHtml(to?.label ?? edge.target)}</div>
                  <div style="color:#55c2e0;margin-top:2px">${escapeHtml(edge.label)}</div>
                  ${edge.definition ? `<div style="opacity:0.65;margin-top:2px">${escapeHtml(edge.definition)}</div>` : ''}
                  ${edge.evidence ? `<div style="opacity:0.5;margin-top:2px">${edge.evidence} 条证据</div>` : ''}
                </div>`
              },
            },
          ],
        } as never) as unknown as G6Graph

        graphRef.current = graph
        graph.on('node:click', ((event: { target?: { id?: unknown } }) => {
          const id = event.target?.id
          if (typeof id === 'string' || typeof id === 'number') {
            latestRef.current.onSelect(String(id))
          }
        }) as never)
        graph.on('node:dblclick', ((event: { target?: { id?: unknown } }) => {
          const id = event.target?.id
          if (typeof id === 'string' || typeof id === 'number') {
            latestRef.current.onActivate?.(String(id))
          }
        }) as never)
        graph.on('canvas:click', (() => latestRef.current.onSelect(null)) as never)
        let raf = 0
        graph.on('aftertransform', (() => {
          if (raf) return
          raf = window.requestAnimationFrame(() => {
            raf = 0
            const current = graphRef.current
            if (current) latestRef.current.onZoomChange?.(current.getZoom())
          })
        }) as never)

        resizeObserver = new ResizeObserver(() => {
          const current = graphRef.current
          const host = containerRef.current
          if (!current || !host) return
          current.resize(
            Math.max(1, Math.round(host.clientWidth)),
            Math.max(1, Math.round(host.clientHeight)),
          )
        })
        resizeObserver.observe(container)
        setReady(true)
      })()

      return () => {
        disposed = true
        setReady(false)
        resizeObserver?.disconnect()
        const graph = graphRef.current
        graphRef.current = null
        if (graph) {
          graph.destroy()
        }
      }
    }, [directed, layoutKey, theme])

    // 节点/边变化才重算图数据与布局；选中只改状态
    useEffect(() => {
      const graph = graphRef.current
      if (!graph || !ready || !nodes.length) return
      const nodeIds = new Set(nodes.map((node) => node.id))
      const safeEdges = edges.filter(
        (edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target),
      )
      const degree = new Map<string, number>()
      for (const edge of safeEdges) {
        degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
        degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
      }
      const labeledIds = new Set(
        [...nodes]
          .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
          .slice(0, MAX_NODE_LABELS)
          .map((node) => node.id),
      )
      const graphData: GraphData = {
        nodes: nodes.map<NodeData>((node) => {
          const value = degree.get(node.id) ?? 0
          const cached = cachedPositionsRef.current?.[node.id]
          return {
            id: node.id,
            data: { ...node },
            style: {
              ...(cached ? { x: cached[0], y: cached[1] } : {}),
              size: Math.min(38, 20 + Math.sqrt(value) * 6),
              fill: colorOf(node.colorKey ?? node.group, theme, groupColors),
              stroke: theme === 'dark' ? '#ffffff' : 'rgba(15,23,42,0.14)',
              lineWidth: 1.5,
              labelText: labeledIds.has(node.id) ? node.label : '',
              labelPlacement: 'bottom',
              labelFontSize: 11,
              labelFontWeight: 400,
              labelFill: theme === 'dark' ? '#a3adbd' : '#475569',
              labelMaxWidth: 96,
              labelWordWrap: true,
              cursor: 'pointer',
            },
          }
        }),
        edges: safeEdges.map<EdgeData>((edge) => ({
          id: edge.id,
          source: edge.source,
          target: edge.target,
          data: { ...edge },
          style: {
            stroke:
              theme === 'dark'
                ? 'rgba(120,135,155,0.24)'
                : 'rgba(100,116,139,0.28)',
            lineWidth: 1 + Math.min(2, Math.log2((edge.evidence ?? 1) + 1) * 0.6),
            endArrow: directed,
            endArrowSize: 5,
            opacity: 0.9,
            labelText: '',
            labelFontSize: 10,
            labelFill: theme === 'dark' ? '#94a3b8' : '#64748b',
            labelBackground: true,
            labelBackgroundFill: theme === 'dark' ? '#14181e' : '#f8fafc',
            labelBackgroundOpacity: 0.88,
            labelPadding: [1, 3],
            cursor: 'pointer',
          },
        })),
      }
      let cancelled = false
      setRendered(false)
      graph.setData(graphData)
      graph
        .render()
        .then(() => {
          if (cancelled) return
          return graph.fitView({ when: 'always', direction: 'both' }, { duration: 220 })
        })
        .then(() => {
          if (cancelled) return
          setRendered(true)
          writeCachedPositions(layoutKey, graph, nodes)
          latestRef.current.onZoomChange?.(graph.getZoom())
        })
        .catch(() => undefined)
      return () => {
        cancelled = true
      }
    }, [nodes, edges, ready, directed, groupColors, theme])

    // 选中态：只更新选中节点/邻居/相关边，避免每次点击全量刷新 1000+ 元素。
    useEffect(() => {
      const graph = graphRef.current
      if (!graph || !ready || !rendered) return
      const nodeIds = new Set(nodes.map((node) => node.id))
      const edgeIds = new Set(edges.map((edge) => edge.id))
      const previous = selectionRef.current

      let frame = 0
      frame = window.requestAnimationFrame(() => {
        const current = graphRef.current
        if (current !== graph) return

        const states: Record<string, string[]> = {}
        for (const id of previous.nodes) {
          if (nodeIds.has(id)) states[id] = []
        }
        for (const id of previous.edges) {
          if (edgeIds.has(id)) states[id] = []
        }

        if (!selectedId) {
          current.setElementState(states, false)
          current.updateEdgeData(
            [...previous.edges]
              .filter((id) => edgeIds.has(id))
              .map((id) => ({ id, style: { labelText: '' } })),
          )
          selectionRef.current = { nodes: new Set(), edges: new Set() }
          return
        }

        const nextNodes = new Set<string>([selectedId])
        const nextEdges = new Set<string>()
        const edgeById = new Map(edges.map((edge) => [edge.id, edge]))
        for (const edge of edges) {
          if (edge.source === selectedId) {
            nextNodes.add(edge.target)
            nextEdges.add(edge.id)
          } else if (edge.target === selectedId) {
            nextNodes.add(edge.source)
            nextEdges.add(edge.id)
          }
        }

        for (const id of nextNodes) {
          if (!nodeIds.has(id)) continue
          states[id] = id === selectedId ? ['selected'] : ['neighbor']
        }
        for (const id of nextEdges) {
          if (edgeIds.has(id)) states[id] = ['active']
        }
        current.setElementState(states, false)

        const touchedEdges = new Set([...previous.edges, ...nextEdges])
        current.updateEdgeData(
          [...touchedEdges]
            .filter((id) => edgeIds.has(id))
            .map((id) => ({
              id,
              style: { labelText: nextEdges.has(id) ? edgeById.get(id)?.label ?? '' : '' },
            })),
        )
        selectionRef.current = { nodes: nextNodes, edges: nextEdges }
      })

      return () => window.cancelAnimationFrame(frame)
    }, [selectedId, nodes, edges, ready, rendered])

    return (
      <div className="knowledge-graph-canvas relative h-full w-full">
        <div ref={containerRef} className="h-full w-full" />
        {!nodes.length ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[13px] text-muted">
            {emptyText}
          </div>
        ) : null}
        {nodes.length && !rendered ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[12px] text-muted">
            正在排布图谱…
          </div>
        ) : null}
      </div>
    )
  },
)
