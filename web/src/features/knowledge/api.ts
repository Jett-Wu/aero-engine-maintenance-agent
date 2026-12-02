export interface KgGraphStats {
  documents: number
  atomic_knowledge: number
  entity_aliases: number
  entities: number
  relations: number
  triples: number
  triple_evidence: number
  technical_atomic: number
  history_atomic: number
  records: number
}

export interface KgHealth {
  ok: boolean
  graph: KgGraphStats
  service?: string
}

export interface KgGraphNode {
  id: string
  label: string
  type: string
  description: string
}

export interface KgGraphEdge {
  id: string
  source: string
  target: string
  label: string
  definition: string
  evidence: number
}

export interface KgGraphPayload {
  nodes: KgGraphNode[]
  edges: KgGraphEdge[]
  graph: KgGraphStats
}

export interface EvidenceFact {
  atomic_id: string
  fact: string
  page: number
  source: string
  document_code: string
  document_name: string
}

export interface EntityEvidence {
  entity: { id: string; name: string; type: string; description: string }
  documents: { code: string; file_name: string }[]
  facts: EvidenceFact[]
}

export async function fetchEntityEvidence(entityId: string): Promise<EntityEvidence> {
  const params = new URLSearchParams({ entityId })
  const res = await fetch(`/api/kg/evidence?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { ok: boolean } & EntityEvidence
  if (!data?.ok) throw new Error('证据加载失败')
  return { entity: data.entity, documents: data.documents ?? [], facts: data.facts ?? [] }
}

export async function fetchGraph(
  code?: string | null,
  limit = 2000,
): Promise<KgGraphPayload> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (code) params.set('code', code)
  const res = await fetch(`/api/kg/graph?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { ok: boolean } & KgGraphPayload
  if (!data?.ok) throw new Error('图谱加载失败')
  return { nodes: data.nodes ?? [], edges: data.edges ?? [], graph: data.graph }
}

/** 后端健康与规模。失败时抛出可展示的短错误。 */
export async function fetchHealth(signal?: AbortSignal): Promise<KgHealth> {
  const res = await fetch('/api/kg/health', {
    signal,
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }
  const data = (await res.json()) as KgHealth
  if (!data?.ok) {
    throw new Error('后端返回异常')
  }
  return data
}

/** 千分位数字，统一中文环境。 */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—'
  return value.toLocaleString('zh-CN')
}

export interface AskEvidence {
  id: string
  atomic_id: string
  fact: string
  kind: string
  page: number
  source: string
  document_code: string
  document_name: string
  score: number
}

export interface AskAnswerItem {
  text: string
  evidence: string[]
  evidence_kind?: 'image'
}

export interface AskAnswerSection {
  title: string
  items: AskAnswerItem[]
}

export interface AskSourceNote {
  document: string
  document_code?: string
  contribution: string
  evidence: string[]
}

export interface AskRiskSignal extends AskAnswerItem {
  level: string
  alternatives?: AskAnswerItem[]
  next_evidence?: AskAnswerItem | null
  source_notes?: AskSourceNote[]
}

export interface AskAnswer {
  headline: string
  summary: string
  risk_level: string | null
  risk_status?: '明显风险' | '疑似风险' | '未发现明显风险' | '无法判断'
  risk_basis?: AskAnswerItem | null
  risk_signal?: AskRiskSignal | null
  source_notes?: AskSourceNote[]
  risk_dimensions?: Partial<Record<'criteria' | 'cause' | 'information' | 'conflict', AskAnswerItem & { state: string; comparison?: string; missing?: string[] }>>
  confidence: string
  sections: AskAnswerSection[]
  limitations: string[]
  terms?: AskAnswerItem[]
}

export interface AskDocument {
  code: string
  file_name: string
}

export interface AskVisual {
  document_code: string
  document_name: string
  page: number
  evidence_ids: string[]
  image_url: string
}

export interface AskResponse {
  ok: boolean
  mode: 'ask' | 'risk'
  query: string
  context_query?: string | null
  actual_query?: string | null
  hypothetical?: boolean
  answer: AskAnswer | null
  notice: string | null
  evidence: AskEvidence[]
  documents: AskDocument[]
  visual: AskVisual[]
  graph: { nodes: KgGraphNode[]; edges: KgGraphEdge[]; focus?: string | null }
  meta: {
    evidence_count: number
    document_count: number
    retrieval: string
    retrieval_ms?: number
    elapsed_ms: number
    generated_elapsed_ms?: number
    visual_count?: number
    visual_selected_count?: number
    visual_sent_count?: number
    cached?: boolean
    reasoning_effort?: string
    llm_ms?: number
    llm_tokens?: { calls: number; prompt_tokens: number; completion_tokens: number }
  }
}

export interface AskContext {
  query: string
  answer: string
  references: { id: string; label: string }[]
  actual_query?: string | null
  history?: { query: string; answer: string; mode?: 'ask' | 'risk' }[]
}

/** 带证据约束的问答/研判；失败时抛出可展示的短错误。 */
export async function askQuestion(
  query: string,
  mode: 'ask' | 'risk',
  signal?: AbortSignal,
  fresh = false,
  context?: AskContext,
  images?: string[],
  onPhase?: (label: string) => void,
): Promise<AskResponse> {
  const res = await fetch(`/api/kg/${mode === 'risk' ? 'risk' : 'ask'}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: onPhase ? 'application/x-ndjson' : 'application/json',
    },
    body: JSON.stringify({ query, fresh, context, images, stream: Boolean(onPhase) }),
    signal,
  })
  if (onPhase && res.ok && res.body) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const streamData: { value: AskResponse | null } = { value: null }
    const consume = (line: string) => {
      if (!line.trim()) return
      let event: { type?: string; label?: string; error?: string; data?: AskResponse }
      try {
        event = JSON.parse(line) as typeof event
      } catch {
        return
      }
      if (event.type === 'phase' && event.label) onPhase(event.label)
      else if (event.type === 'result' && event.data) streamData.value = event.data
      else if (event.type === 'error') throw new Error(event.error || '分析失败')
    }
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      lines.forEach(consume)
    }
    buffer += decoder.decode()
    consume(buffer)
    const data = streamData.value
    if (!data) throw new Error('分析结果为空')
    if (!data.ok) throw new Error(data.notice || '问答请求失败')
    return data
  }
  let data: (AskResponse & { error?: string }) | null = null
  try {
    data = (await res.json()) as AskResponse & { error?: string }
  } catch {
    data = null
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`)
  }
  if (!data?.ok) {
    throw new Error(data?.error || data?.notice || '问答请求失败')
  }
  return data
}
