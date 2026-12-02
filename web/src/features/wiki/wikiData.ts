export interface WikiPage {
  id: string
  title: string
  display_title_zh: string
  aliases: string[]
  primary_category: string
  summary: string
  canonical_url: string
  fetch_status: string
  license: string
  attribution: string
}

export interface WikiLink {
  from: string
  to: string
  to_title: string
  anchor_text: string
  section: string
  count: number
}

export interface WikiGraphNode {
  id: string
  label: string
  group: string
  description: string
  colorKey?: string
}

export interface WikiGraphEdge {
  id: string
  source: string
  target: string
  label: string
  evidence: number
}

interface WikiData {
  pages: WikiPage[]
  links: WikiLink[]
}

let cache: WikiData | null = null
let inflight: Promise<WikiData> | null = null

async function fetchJson<T>(file: string): Promise<T> {
  const response = await fetch(`/datasets/${file}`, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`Wiki 数据加载失败（HTTP ${response.status}）`)
  return (await response.json()) as T
}

export function loadWikiData(): Promise<WikiData> {
  if (cache) return Promise.resolve(cache)
  if (!inflight) {
    inflight = Promise.all([
      fetchJson<WikiPage[]>('pages.json'),
      fetchJson<WikiLink[]>('links.json'),
    ])
      .then(([pages, links]) => {
        cache = { pages, links }
        return cache
      })
      .catch((error) => {
        inflight = null
        throw error
      })
  }
  return inflight
}

export function buildWikiGraph(data: WikiData): {
  nodes: WikiGraphNode[]
  edges: WikiGraphEdge[]
} {
  const visible = data.pages.filter((page) => page.fetch_status === 'ok')
  const visibleIds = new Set(visible.map((page) => page.id))
  const directed = new Map<string, { from: string; to: string; count: number }>()
  for (const link of data.links) {
    if (!visibleIds.has(link.from) || !visibleIds.has(link.to)) continue
    const key = `${link.from}->${link.to}`
    const entry = directed.get(key)
    if (entry) entry.count += link.count ?? 1
    else directed.set(key, { from: link.from, to: link.to, count: link.count ?? 1 })
  }
  const seenPairs = new Set<string>()
  const edges: WikiGraphEdge[] = []
  for (const entry of directed.values()) {
    const pair = [entry.from, entry.to].sort().join('~')
    if (seenPairs.has(pair)) continue
    seenPairs.add(pair)
    const reverse = directed.get(`${entry.to}->${entry.from}`)
    const total = entry.count + (reverse?.count ?? 0)
    edges.push({
      id: pair,
      source: entry.from,
      target: entry.to,
      label: `正文 ${total} 处`,
      evidence: total,
    })
  }
  const nodes: WikiGraphNode[] = visible.map((page) => ({
    id: page.id,
    label: page.display_title_zh,
    group: '词条',
    description: page.summary,
    colorKey: page.id,
  }))
  return { nodes, edges }
}
