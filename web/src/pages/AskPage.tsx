import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  LoaderCircle,
  Network,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react'
import { Button } from '../components/Button'
const KnowledgeGraphCanvas = lazy(() => import('../components/KnowledgeGraphCanvas').then((module) => ({ default: module.KnowledgeGraphCanvas })))
import { ModeSwitch } from '../components/ModeSwitch'
import {
  fetchDocuments,
  documentFileUrl,
  type LibraryDocument,
} from '../features/library/api'
import {
  askQuestion,
  formatCount,
  type AskAnswerItem,
  type AskEvidence,
  type AskResponse,
  type AskContext,
  type AskVisual,
} from '../features/knowledge/api'
import { PROMPT_EXAMPLES } from '../features/knowledge/examples'
import { useAskSessionStore, type AskImage, type AskPhase, type AskTurn } from '../features/knowledge/askSessionStore'
import { usePageTitle } from '../hooks/usePageTitle'
import { useAppStore } from '../store/appStore'
import { cn } from '../lib/cn'

function documentSubtitle(document: LibraryDocument): string {
  const page = document.pages ? `${document.pages} 页` : '页数未知'
  return `${page} · ${formatCount(document.atomic_count)} 事实`
}

function formatQuestionTime(value: number | null): string {
  if (!value) return ''
  return new Date(value).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function formatElapsed(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

function evidenceHref(evidence: AskEvidence): string {
  const base = documentFileUrl(evidence.document_code)
  const isPdf = evidence.document_name.toLowerCase().endsWith('.pdf')
  return isPdf && evidence.page > 0 ? `${base}#page=${evidence.page}` : base
}

function evidenceLocation(evidence: AskEvidence): string {
  return evidence.page > 0 ? `${evidence.document_name} · 第 ${evidence.page} 页` : evidence.document_name
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败，请稍后重试'
}

function readImageFiles(files: File[]): Promise<AskImage[]> {
  return Promise.all(
    files.filter((file) => file.type.startsWith('image/')).map(
      (file) =>
        new Promise<AskImage>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => {
            if (typeof reader.result !== 'string') {
              reject(new Error('图片读取失败'))
              return
            }
            resolve({
              id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
              name: file.name,
              dataUrl: reader.result,
            })
          }
          reader.onerror = () => reject(new Error('图片读取失败'))
          reader.readAsDataURL(file)
        }),
    ),
  )
}

function fullAnswerText(result: AskResponse): string {
  const answer = result.answer
  if (!answer) return ''
  return [
    answer.headline,
    answer.summary,
    ...answer.sections.flatMap((section) => section.items.map((item) => item.text)),
    ...(answer.terms ?? []).map((item) => item.text),
    ...answer.limitations,
  ].filter(Boolean).join('\n')
}

const RISK_TONES: Record<string, string> = {
  明显风险: 'border-danger/25 bg-danger/8 text-danger',
  疑似风险: 'border-warning/25 bg-warning/8 text-warning',
  未发现明显风险: 'border-success/25 bg-success/8 text-success',
  无法判断: 'border-border-strong bg-surface text-foreground-secondary',
  高: 'border-danger/25 bg-danger/8 text-danger',
  中: 'border-warning/25 bg-warning/8 text-warning',
  低: 'border-success/25 bg-success/8 text-success',
  待确认: 'border-border-strong bg-surface text-foreground-secondary',
}

function CitationText({
  text,
  validIds,
  onCitation,
}: {
  text: string
  validIds: Set<string>
  onCitation: (id: string) => void
}) {
  const parts = text.split(/(\[E\d+\])/g)
  return (
    <>
      {parts.map((part, index) => {
        const match = /^\[(E\d+)\]$/.exec(part)
        if (!match || !validIds.has(match[1])) return <span key={`${part}-${index}`}>{part}</span>
        return <CitationChip key={`${part}-${index}`} id={match[1]} onCitation={onCitation} />
      })}
    </>
  )
}

function CitationChip({ id, onCitation }: { id: string; onCitation: (id: string) => void }) {
  return (
    <span className="group/citation relative inline-flex align-baseline">
      <button
        type="button"
        onClick={() => onCitation(id)}
        aria-label={`查看证据 ${id} 的原文`}
        className="inline-flex h-5 cursor-pointer items-center rounded-[4px] border border-primary/25 bg-primary-soft px-1.5 text-[12px] font-semibold leading-none text-primary transition-colors hover:border-primary/50 hover:bg-primary/15"
      >
        {id}
      </button>
      <span className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-[6px] bg-foreground px-2 py-1 text-[13px] font-medium text-background opacity-0 shadow-lg transition-opacity duration-150 group-hover/citation:opacity-100 group-focus-within/citation:opacity-100">
        查看原文 {id}
      </span>
    </span>
  )
}

function cleanEvidenceLabel(text: string) {
  return text.replace(/^E\d+\s*(?:报告|处理结论|报告结论|案例|原文|资料|手册)?\s*[：:]\s*/, '')
}

function AnswerItem({
  item,
  validIds,
  onCitation,
}: {
  item: AskAnswerItem
  validIds: Set<string>
  onCitation: (id: string) => void
}) {
  const inlineIds = new Set(
    Array.from(item.text.matchAll(/\[(E\d+)\]/g)).map((match) => match[1]),
  )
  const extraIds = item.evidence.filter((id) => !inlineIds.has(id) && validIds.has(id))
  return (
    <li className="flex gap-2.5">
      <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-primary/60" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-[14px] leading-[1.6] text-foreground-secondary">
          {extraIds.length ? (
            <span className="mr-1 inline-flex items-center gap-1 align-baseline">
              {extraIds.map((id) => (
                <CitationChip key={id} id={id} onCitation={onCitation} />
              ))}
            </span>
          ) : null}
          <CitationText text={cleanEvidenceLabel(item.text)} validIds={validIds} onCitation={onCitation} />
        </p>
      </div>
    </li>
  )
}

function LoadingCard({ mode, status }: { mode: 'ask' | 'risk'; status: string }) {
  return (
    <div className="answer-reveal rounded-[14px] border border-border bg-background" aria-live="polite">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Sparkles size={15} className="text-primary" />
          <h3 className="text-[14px] font-medium text-foreground">分析结果</h3>
          <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-[12px] text-muted">
            {mode === 'risk' ? '风险研判' : '知识问答'}
          </span>
        </div>
        <span className="inline-flex items-center gap-1.5 text-[12px] text-muted">
          <LoaderCircle size={13} className="animate-spin" />
          处理中
        </span>
      </div>
      <div className="px-4 py-4">
        <div className="flex items-center gap-2.5 text-[14px] text-foreground-secondary">
          <span className="relative flex size-2 shrink-0">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/35" />
            <span className="relative inline-flex size-2 rounded-full bg-primary" />
          </span>
          <span aria-live="polite">{status}</span>
        </div>
        <div className="mt-4 h-1 overflow-hidden rounded-full bg-surface" aria-hidden="true">
          <span className="loading-sweep block h-full w-1/3 rounded-full bg-primary/35" />
        </div>
        <div className="mt-5 space-y-2.5" aria-hidden="true">
          <span className="answer-skeleton block h-2.5 w-[88%] rounded-full" />
          <span className="answer-skeleton block h-2.5 w-[96%] rounded-full [animation-delay:120ms]" />
          <span className="answer-skeleton block h-2.5 w-[64%] rounded-full [animation-delay:240ms]" />
        </div>
        <div className="mt-5 grid grid-cols-3 gap-2" aria-hidden="true">
          <span className="answer-skeleton h-16 rounded-[8px]" />
          <span className="answer-skeleton h-16 rounded-[8px] [animation-delay:100ms]" />
          <span className="answer-skeleton h-16 rounded-[8px] [animation-delay:200ms]" />
        </div>
      </div>
    </div>
  )
}

function ErrorCard({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-[14px] border border-danger/25 bg-danger/5 px-4 py-4" role="alert">
      <div className="flex items-start gap-2.5">
        <AlertCircle size={16} className="mt-0.5 shrink-0 text-danger" />
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-foreground">分析失败</p>
          <p className="mt-1 text-[12px] leading-[1.6] text-foreground-secondary">{message}</p>
          <Button size="sm" variant="secondary" className="mt-3" onClick={onRetry}>
            重试
          </Button>
        </div>
      </div>
    </div>
  )
}

function NoticeCard({ result }: { result: AskResponse }) {
  const hasEvidence = result.evidence.length > 0
  return (
    <div className="rounded-[14px] border border-warning/25 bg-warning/5 px-4 py-4" role="status">
      <div className="flex items-start gap-2.5">
        <AlertCircle size={16} className="mt-0.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-foreground">
            {hasEvidence ? '证据已检索，结论未生成' : '暂无可依据的证据'}
          </p>
          <p className="mt-1 text-[12px] leading-[1.6] text-foreground-secondary">
            {result.notice || '请更换问法，或先在文档库补充并解析相关资料。'}
          </p>
          {hasEvidence ? (
            <p className="mt-2 text-[12px] text-muted">
              右侧已列出 {result.evidence.length} 条相关证据，可直接核对原文。
            </p>
          ) : null}
        </div>
      </div>
    </div>
  )
}

const MemoizedAnswerCard = memo(
  AnswerCard,
  (previous, next) => previous.result === next.result,
)

function QuestionImages({
  images,
  onPreview,
}: {
  images?: AskImage[]
  onPreview: (image: AskImage) => void
}) {
  if (!images?.length) return null
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {images.map((image) => (
        <button
          key={image.id}
          type="button"
          onClick={() => onPreview(image)}
          title="查看大图"
          aria-label={`查看图片 ${image.name}`}
          className="size-14 overflow-hidden rounded-[8px] border border-border bg-background transition-opacity hover:opacity-85"
        >
          <img src={image.dataUrl} alt={image.name} className="size-full object-cover" />
        </button>
      ))}
    </div>
  )
}

const CONTEXT_SOFT_LIMIT = 64_000

function ContextMeter({ chars }: { chars: number }) {
  const percent = Math.min(100, Math.round((chars / CONTEXT_SOFT_LIMIT) * 100))
  const radius = 9
  const circumference = 2 * Math.PI * radius
  const offset = circumference * (1 - percent / 100)
  const tone = percent >= 90 ? 'text-danger' : percent >= 70 ? 'text-warning' : 'text-primary'
  const title = `当前会话约 ${chars.toLocaleString()} 字 / ${CONTEXT_SOFT_LIMIT.toLocaleString()} 字；仅作长度提示，不截断`
  return (
    <div className={cn('flex items-center gap-2 text-[14px] tabular-nums', tone)} title={title} aria-label={title}>
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <circle cx="11" cy="11" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.15" strokeWidth="2" />
        <circle
          cx="11"
          cy="11"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 11 11)"
          className="transition-[stroke-dashoffset] duration-300 ease-apple"
        />
      </svg>
      <span>{percent}%</span>
    </div>
  )
}

function AnswerCard({
  result,
  onCitation,
}: {
  result: AskResponse
  onCitation: (id: string) => void
}) {
  const answer = result.answer
  if (!answer) return <NoticeCard result={result} />
  const validIds = new Set(result.evidence.map((evidence) => evidence.id))
  const riskStatus = answer.risk_status ?? (
    answer.risk_level === '高' ? '明显风险'
      : answer.risk_level === '中' ? '疑似风险'
        : answer.risk_level === '低' ? '未发现明显风险'
          : answer.risk_level ? '无法判断' : ''
  )
  const riskTone = riskStatus ? RISK_TONES[riskStatus] ?? RISK_TONES['无法判断'] : ''
  const headlineItem = answer.sections.flatMap((section) => section.items).find((item) => item.text === answer.headline)
  const sections = answer.sections.map((section) => ({ ...section, items: section.items.filter((item) => item !== headlineItem) }))
    .filter((section) => section.items.length > 0)
  const signal = answer.risk_signal ?? null
  const sourceNotes = signal?.source_notes ?? answer.source_notes ?? []
  const sourceSummary = [...new Map(sourceNotes.map((note) => [note.document, note])).values()]
    .map((note) => `${note.document}${note.evidence.length ? `（${note.evidence.join(' / ')}）` : ''}`)
    .join('；')
  const orderedSections = result.mode === 'risk'
    ? [...sections].sort((left, right) => {
        const rank = (title: string) => title === '处置参考' ? 0 : title === '判据核对' ? 1 : 2
        return rank(left.title) - rank(right.title)
      })
    : sections
  const visualPages: AskVisual[] = (() => {
    const seen = new Set(result.visual.map((visual) => `${visual.document_code}:${visual.page}`))
    const extras: AskVisual[] = []
    for (const evidence of result.evidence) {
      if (!evidence.page || evidence.page <= 0 || !evidence.document_name.toLowerCase().endsWith('.pdf')) continue
      const key = `${evidence.document_code}:${evidence.page}`
      if (seen.has(key)) continue
      seen.add(key)
      extras.push({
        document_code: evidence.document_code,
        document_name: evidence.document_name,
        page: evidence.page,
        evidence_ids: [evidence.id],
        image_url: `/api/kg/page-image?code=${encodeURIComponent(evidence.document_code)}&page=${evidence.page}`,
      })
      if (extras.length >= 3) break
    }
    return [...result.visual, ...extras]
  })()
  const visibleLimitations = answer.limitations.filter(
    (item) => !/部分生成条目未通过|部分抽取摘要尚未回取原文|工程参考判断来自事件\/报告证据|本系统只能提供资料核对与工程参考/.test(item),
  )
  const renderSection = (section: (typeof sections)[number]) => {
          const sectionTitle = result.mode === 'risk'
            ? (section.title === '处置参考' ? '处置建议' : section.title === '判据核对' ? '关键依据' : section.title)
            : section.title
          const agentAdvice = sectionTitle === '处置建议'
          return (
            <section
              key={section.title}
              className={agentAdvice
                ? 'mt-3.5 rounded-[10px] border border-primary/25 bg-primary-soft/60 px-3.5 py-3'
                : 'mt-3.5 border-t border-border pt-3'}
            >
              <div className="flex items-center gap-1.5">
                {agentAdvice ? <Sparkles size={14} strokeWidth={1.9} className="shrink-0 text-primary" /> : null}
                <h5 className={agentAdvice
                  ? 'text-[15px] font-semibold text-foreground'
                  : 'text-[14px] font-medium text-foreground'}>
                  {sectionTitle}
                </h5>
              </div>
              <ul className="mt-1.5 space-y-1.5">
                {section.items.map((item, index) => (
                  <AnswerItem
                    key={`${section.title}-${index}`}
                    item={item}
                    validIds={validIds}
                    onCitation={onCitation}
                  />
                ))}
              </ul>
              {section.title === '判据核对' && sourceSummary ? (
                <p className="mt-2 text-[13px] leading-[1.6] text-muted">
                  <span className="font-medium text-foreground-secondary">主要来源：</span>{sourceSummary}
                </p>
              ) : null}
            </section>
          )
  }
  return (
    <div className="answer-reveal overflow-hidden rounded-[14px] border border-border bg-background" aria-live="polite">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={15} className="shrink-0 text-primary" />
          <h3 className="text-[14px] font-medium text-foreground">分析结果</h3>
          <span className="shrink-0 rounded-full border border-border bg-surface px-2 py-0.5 text-[12px] text-muted">
            {result.mode === 'risk' ? '风险研判' : '知识问答'}
          </span>
        </div>
        <span className="hidden shrink-0 text-[12px] text-muted sm:inline">点击 E 编号查看原文</span>
      </div>
      <div className="px-4 py-4">
        {signal ? (
          <div className={cn('mb-2 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium', riskTone)}>
            <AlertTriangle size={13} />
            {result.hypothetical ? '假设情景 · ' : ''}研判风险 · {riskStatus || '无法判断'}
          </div>
        ) : answer.risk_level ? (
          <div className={cn('mb-2 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium', riskTone)}>
            <AlertTriangle size={13} />
            {result.hypothetical ? '假设情景 · ' : ''}研判风险 · {riskStatus || '无法判断'}
          </div>
        ) : null}
        <h4 className="text-[16px] font-semibold leading-[1.5] text-foreground">
          {headlineItem?.evidence.filter((id) => validIds.has(id) && !answer.headline.includes(`[${id}]`)).map((id) => (
            <span key={id} className="mr-1 inline-flex"><CitationChip id={id} onCitation={onCitation} /></span>
          ))}
          <CitationText text={answer.headline} validIds={validIds} onCitation={onCitation} />
        </h4>
        {answer.summary && answer.summary !== answer.headline ? (
          <p className="mt-2 text-[13px] leading-[1.6] text-foreground-secondary">
            <CitationText text={answer.summary} validIds={validIds} onCitation={onCitation} />
          </p>
        ) : null}
        {result.mode === 'risk' ? orderedSections.filter((section) => section.title === '处置参考').map(renderSection) : null}
        {visualPages.length ? (
          <div className="mt-3.5 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="text-[14px] font-medium text-foreground">原资料页</h5>
              <span className="text-[12px] text-muted">点击缩略图打开原资料</span>
            </div>
            <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {visualPages.map((visual) => (
                <a
                  key={`${visual.document_code}-${visual.page}`}
                  href={`${documentFileUrl(visual.document_code)}#page=${visual.page}`}
                  target="_blank"
                  rel="noreferrer"
                  title={`打开 ${visual.document_name} 第 ${visual.page} 页`}
                  className="group overflow-hidden rounded-[10px] border border-border bg-background transition-colors hover:border-primary/35"
                >
                  <div className="relative h-[132px] overflow-hidden bg-surface">
                    <img
                      src={visual.image_url}
                      alt={`${visual.document_name} 第 ${visual.page} 页`}
                      loading="lazy"
                      className="h-full w-full object-cover object-top transition-opacity duration-200 group-hover:opacity-90"
                    />
                    <span className="absolute left-2 top-2 rounded-[5px] bg-black/55 px-1.5 py-0.5 text-[11px] font-medium text-white">
                      第 {visual.page} 页
                    </span>
                  </div>
                  <div className="px-3 py-2.5">
                    <p className="truncate text-[13px] font-medium text-foreground">{visual.document_name}</p>
                    <p className="mt-0.5 text-[12px] text-muted">{visual.evidence_ids.join(' / ')}</p>
                  </div>
                </a>
              ))}
            </div>
          </div>
        ) : null}
        {result.mode === 'risk' ? orderedSections.filter((section) => section.title !== '处置参考').map(renderSection) : orderedSections.map(renderSection)}
        {answer.risk_dimensions && Object.keys(answer.risk_dimensions).length ? (
          <div className="mt-4 grid grid-cols-1 gap-3 xl:grid-cols-2">
            {([['criteria', '判据触发'], ['information', '信息充分性'], ['conflict', '证据冲突']] as const)
              .filter(([key]) => !(signal && key === 'criteria'))
              .map(([key, label]) => {
              const dimension = answer.risk_dimensions?.[key]
              return dimension ? (
                <div key={key} className="rounded-[8px] border border-border p-3">
                  <p className="mb-1.5 text-[14px] font-medium text-foreground">{label} · {dimension.state}</p>
                  <AnswerItem item={dimension} validIds={validIds} onCitation={onCitation} />
                  {dimension.missing?.length ? (
                    <p className="mt-1.5 text-[12px] leading-[1.6] text-muted">待核对：{dimension.missing.join('；')}</p>
                  ) : null}
                </div>
              ) : null
            })}
          </div>
        ) : null}
        {answer.terms?.length ? (
          <section className="mt-3.5 border-t border-border pt-3">
            <h5 className="text-[14px] font-medium text-foreground">术语说明</h5>
            <ul className="mt-1.5 space-y-1.5">
              {answer.terms.map((item, index) => (
                <AnswerItem key={index} item={item} validIds={validIds} onCitation={onCitation} />
              ))}
            </ul>
          </section>
        ) : null}
        {visibleLimitations.length ? (
          <div className="mt-3.5 rounded-[8px] bg-surface px-4 py-2.5">
            <p className="text-[14px] font-medium text-foreground">证据缺口</p>
            <ul className="mt-2 space-y-0.5">
              {visibleLimitations.map((limitation, index) => (
                <li key={`${limitation}-${index}`} className="text-[14px] leading-[1.6] text-muted">
                  {limitation}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-[14px] text-muted">
        <span>
          基于 {result.evidence.length} 条证据 · {result.documents.length} 份资料
        </span>
        <span
          title={
            result.meta.llm_tokens
              ? `生成 ${result.meta.llm_ms ?? '—'}ms · prompt ${result.meta.llm_tokens.prompt_tokens} / completion ${result.meta.llm_tokens.completion_tokens} tokens`
              : undefined
          }
        >
          {result.meta.cached
            ? '缓存回答'
            : result.meta.reasoning_effort && result.meta.reasoning_effort !== 'none'
              ? '深度推理'
              : '实时推理'}{' '}
          · {result.meta.retrieval === 'hybrid' ? '混合检索' : '关键词检索'} ·{' '}
          {formatElapsed(result.meta.elapsed_ms)}
        </span>
      </div>
    </div>
  )
}

function EvidenceList({
  result,
  documents,
  loading,
  loadingLabel,
  highlightedId,
  registerRow,
  onFocus,
  documentRowHeight,
}: {
  result: AskResponse | null
  documents: LibraryDocument[]
  loading: boolean
  loadingLabel: string
  highlightedId: string | null
  registerRow: (id: string, element: HTMLAnchorElement | null) => void
  onFocus: (id: string) => void
  documentRowHeight?: number
}) {
  if (loading) {
    return (
      <div className="p-3" aria-live="polite">
        <div className="flex items-center gap-2.5 text-[14px] text-foreground-secondary">
          <span className="relative flex size-2 shrink-0">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/35" />
            <span className="relative inline-flex size-2 rounded-full bg-primary" />
          </span>
          <span>{loadingLabel}</span>
        </div>
        <div className="mt-4 space-y-2">
          {[0, 1, 2].map((item) => (
            <div key={item} className="rounded-[8px] border border-border/70 px-3 py-2.5">
              <span className="answer-skeleton block h-2.5 w-[34%] rounded-full" />
              <span className="answer-skeleton mt-2 block h-2.5 w-[92%] rounded-full" />
              <span className="answer-skeleton mt-1.5 block h-2.5 w-[68%] rounded-full" />
            </div>
          ))}
        </div>
      </div>
    )
  }
  if (result?.evidence.length) {
    return (
      <div className="space-y-2 p-3">
        {result.evidence.map((evidence) => {
          const highlighted = highlightedId === evidence.id
          return (
            <a
              key={evidence.id}
              href={evidenceHref(evidence)}
              target="_blank"
              rel="noreferrer"
              ref={(element) => registerRow(evidence.id, element)}
              onClick={() => onFocus(evidence.id)}
              className={cn(
                'block rounded-[8px] border px-3 py-2.5 transition-colors',
                highlighted
                  ? 'border-primary/45 bg-primary-soft/70'
                  : 'border-border/70 bg-background hover:border-primary/30 hover:bg-surface-hover/50',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex h-5 items-center rounded-[4px] border border-primary/20 bg-primary-soft px-1.5 text-[12px] font-medium text-primary">
                  {evidence.id}
                </span>
                <span className="text-[12px] text-muted">
                  {evidence.kind === 'history' ? '历史记录' : '技术资料'}
                </span>
              </div>
              <p className="mt-1.5 line-clamp-3 text-[13px] leading-[1.55] text-foreground-secondary">
                {evidence.fact}
              </p>
              <p className="mt-1.5 truncate text-[12px] text-muted">
                {evidenceLocation(evidence)}
              </p>
            </a>
          )
        })}
      </div>
    )
  }
  if (!result && documents.length) {
    return (
      <div className="divide-y divide-border">
        {documents.map((document) => (
          <Link
            key={document.code}
            to={`/library?doc=${encodeURIComponent(document.code)}`}
            style={documentRowHeight ? { height: documentRowHeight } : undefined}
            className="flex items-center gap-2.5 px-4 py-3 transition-colors hover:bg-surface-hover"
          >
            <span className="grid size-7 shrink-0 place-items-center rounded-[7px] border border-border bg-background text-muted">
              <FileText size={13} strokeWidth={1.7} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] text-foreground">{document.file_name}</span>
              <span className="mt-0.5 block text-[12px] text-muted">{documentSubtitle(document)}</span>
            </span>
          </Link>
        ))}
      </div>
    )
  }
  return (
    <div className="flex h-full min-h-[180px] flex-col items-center justify-center px-5 text-center">
      <FileText size={18} className="text-muted" strokeWidth={1.7} />
      <p className="mt-2 text-[12px] text-foreground-secondary">
        {result ? '本次未检索到可用证据' : '暂无可参考的资料'}
      </p>
      <p className="mt-1 text-[12px] text-muted">
        {result ? '尝试补充型号、部件或现象。' : '先上传并解析资料，再开始提问。'}
      </p>
    </div>
  )
}

function ReferencePanel({
  result,
  documents,
  loading,
  loadingLabel,
  highlightedId,
  registerRow,
  onFocus,
}: {
  result: AskResponse | null
  documents: LibraryDocument[]
  loading: boolean
  loadingLabel: string
  highlightedId: string | null
  registerRow: (id: string, element: HTMLAnchorElement | null) => void
  onFocus: (id: string) => void
}) {
  const count = result ? result.evidence.length : documents.length
  const scrollRef = useRef<HTMLDivElement>(null)
  const [viewportHeight, setViewportHeight] = useState(0)

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const measure = () => setViewportHeight(element.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [result, documents, loading])

  // 文档列表按“完整可见行数”均分高度，初始不会露出下一条的半行。
  const documentRows =
    !result && documents.length && viewportHeight ? Math.max(3, Math.floor(viewportHeight / 64)) : 0
  const documentRowHeight = documentRows ? viewportHeight / documentRows : undefined

  return (
    <section className="flex min-h-[240px] min-w-0 flex-col overflow-hidden rounded-[16px] border border-border bg-background lg:min-h-0">
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <FileText size={15} className="shrink-0 text-muted" />
          <h2 className="truncate text-[14px] font-medium text-foreground">
            {result ? '参考依据' : '参考文档'}
          </h2>
          {count > 0 ? (
            <span className="shrink-0 rounded-full bg-surface-hover px-2 py-0.5 text-[12px] tabular-nums text-muted">
              {formatCount(count)}
            </span>
          ) : null}
        </div>
        <Link
          to="/library"
          className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-muted hover:text-primary"
        >
          文档库
          <ChevronRight size={13} />
        </Link>
      </div>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2 [scrollbar-gutter:stable]"
      >
        <EvidenceList
          result={result}
          documents={documents}
          loading={loading}
          loadingLabel={loadingLabel}
          highlightedId={highlightedId}
          registerRow={registerRow}
          onFocus={onFocus}
          documentRowHeight={documentRowHeight}
        />
      </div>
    </section>
  )
}

const MemoizedReferencePanel = memo(ReferencePanel)

function EmptyGraph({ result, loading, loadingLabel }: { result: AskResponse | null; loading: boolean; loadingLabel: string }) {
  if (loading) {
    return (
      <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-5 text-center" aria-live="polite">
        <div className="w-full max-w-[260px] space-y-3">
          <span className="answer-skeleton mx-auto block h-3 w-28 rounded-full" />
          <div className="flex items-center justify-center gap-4">
            <span className="answer-skeleton size-10 rounded-full" />
            <span className="answer-skeleton h-px w-10" />
            <span className="answer-skeleton size-10 rounded-full" />
          </div>
          <p className="text-[14px] text-foreground-secondary">{loadingLabel}</p>
        </div>
      </div>
    )
  }
  return (
    <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-5 text-center">
      <span className="grid size-10 place-items-center rounded-[11px] border border-border bg-background text-muted">
        <Network size={18} strokeWidth={1.7} />
      </span>
      <p className="mt-3 text-[14px] font-medium text-foreground">
        {result ? '本次证据暂无关联图谱' : '等待提问'}
      </p>
      <p className="mt-1 max-w-[220px] text-[12px] leading-[1.55] text-muted">
        {result ? '证据仍可在右侧参考依据中查看。' : '提问后在这里显示相关实体与关系。'}
      </p>
    </div>
  )
}

function GraphPanel({
  result,
  selectedNodeId,
  loading,
  loadingLabel,
  onSelectNode,
}: {
  result: AskResponse | null
  selectedNodeId: string | null
  loading: boolean
  loadingLabel: string
  onSelectNode: (id: string | null) => void
}) {  const sourceNodes = result?.graph.nodes ?? []
  const sourceEdges = result?.graph.edges ?? []
  const nodes = sourceNodes.slice(0, 120).map((node) => ({
    id: node.id,
    label: node.label,
    group: node.type || '其他',
    description: node.description,
  }))
  const visibleIds = new Set(nodes.map((node) => node.id))
  const edges = sourceEdges.filter((edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target))
  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? null
  const navigate = useNavigate()
  const graphHref = selectedNode
    ? `/graph?entity=${encodeURIComponent(selectedNode.id)}`
    : '/graph'
  return (
    <section className="flex min-h-[300px] min-w-0 flex-col overflow-hidden rounded-[16px] border border-border bg-background lg:min-h-0">
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <Network size={15} className="shrink-0 text-muted" />
          <h2 className="truncate text-[14px] font-medium text-foreground">相关知识子图</h2>
          {nodes.length ? (
            <span className="shrink-0 rounded-full bg-surface-hover px-2 py-0.5 text-[12px] tabular-nums text-muted">
              {nodes.length} 实体 · {edges.length} 关系
            </span>
          ) : null}
        </div>
        <Link
          to={graphHref}
          className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-muted hover:text-primary"
        >
          知识图谱
          <ChevronRight size={13} />
        </Link>
      </div>
      <div className="min-h-[220px] flex-1 overflow-hidden">
        {nodes.length ? (
          edges.length ? (
            <Suspense fallback={<div className="grid h-full min-h-[220px] place-items-center text-[12px] text-muted">正在加载图谱…</div>}>
              <KnowledgeGraphCanvas
                nodes={nodes}
                edges={edges}
                selectedId={selectedNodeId}
                onSelect={onSelectNode}
                onActivate={(id) => navigate(`/graph?entity=${encodeURIComponent(id)}`)}
                groupColors={{}}
                emptyText="暂无可视化节点"
              />
            </Suspense>
          ) : (
            <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-5 text-center">
              <Network size={18} className="text-muted" strokeWidth={1.7} />
              <p className="mt-2 text-[14px] font-medium text-foreground">
                本次证据识别到 {nodes.length} 个实体
              </p>
              <p className="mt-1 text-[12px] text-muted">这些实体暂未形成可连接的关系</p>
              <div className="mt-3 flex max-w-[360px] flex-wrap justify-center gap-1.5">
                {nodes.slice(0, 8).map((node) => (
                  <Link
                    key={node.id}
                    to={`/graph?entity=${encodeURIComponent(node.id)}`}
                    className="max-w-[160px] truncate rounded-full border border-border bg-background px-2 py-0.5 text-[12px] text-foreground-secondary transition-colors hover:border-primary/40 hover:text-primary"
                  >
                    {node.label}
                  </Link>
                ))}
              </div>
            </div>
          )
        ) : (
          <EmptyGraph result={result} loading={loading} loadingLabel={loadingLabel} />
        )}
      </div>
      {result ? (
        selectedNode ? (
          <div className="shrink-0 border-t border-border px-4 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-[13px] font-medium text-foreground">{selectedNode.label}</p>
              <span className="shrink-0 rounded-full bg-surface-hover px-1.5 py-0.5 text-[12px] text-muted">
                {selectedNode.group}
              </span>
            </div>
            <p className="mt-1 line-clamp-2 text-[12px] leading-[1.5] text-muted">
              {selectedNode.description || '暂无实体描述'}
            </p>
            <Link
              to={graphHref}
              className="mt-2 inline-flex items-center gap-1 text-[12px] text-primary hover:underline"
            >
              在知识图谱中查看
              <ExternalLink size={12} />
            </Link>
          </div>
        ) : (
          <div className="shrink-0 border-t border-border px-4 py-2.5 text-[12px] text-muted">
            点击节点查看实体信息，双击打开知识图谱
          </div>
        )
      ) : null}
    </section>
  )
}

const MemoizedGraphPanel = memo(GraphPanel)

export function AskPage() {
  usePageTitle('智能问答和风险研判')

  const mode = useAppStore((state) => state.mode)
  const setMode = useAppStore((state) => state.setMode)
  const pendingPrompt = useAppStore((state) => state.pendingPrompt)
  const consumePrompt = useAppStore((state) => state.consumePrompt)

  const session = useAskSessionStore.getState()
  const [text, setText] = useState(session.text)
  const [attachments, setAttachments] = useState<AskImage[]>([])
  const [progressLabel, setProgressLabel] = useState('正在理解问题…')
  const [questionImages, setQuestionImages] = useState<AskImage[]>(session.questionImages ?? [])
  const [previewImage, setPreviewImage] = useState<AskImage | null>(null)
  const [question, setQuestion] = useState<string | null>(session.question)
  const [questionAt, setQuestionAt] = useState<number | null>(session.questionAt)
  const [submittedMode, setSubmittedMode] = useState<'ask' | 'risk'>(session.submittedMode)
  const [phase, setPhase] = useState<AskPhase>(
    session.phase === 'loading' ? (session.result ? 'ready' : 'idle') : session.phase,
  )
  const [result, setResult] = useState<AskResponse | null>(session.result)
  const [turns, setTurns] = useState<AskTurn[]>(session.turns)
  const [referenceResult, setReferenceResult] = useState<AskResponse | null>(session.referenceResult)
  const currentContext = useRef<AskContext | undefined>(session.context)
  const editing = useRef(false)
  const [error, setError] = useState<string | null>(session.error)
  const [copied, setCopied] = useState(false)
  const [highlightedEvidence, setHighlightedEvidence] = useState<string | null>(null)
  const [documents, setDocuments] = useState<LibraryDocument[]>([])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const latestTurnRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const evidenceRefs = useRef(new Map<string, HTMLAnchorElement>())

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    useAskSessionStore.getState().setSession({
      question,
      questionAt,
      questionImages,
      submittedMode,
      text,
      turns,
      result,
      referenceResult,
      error,
      phase: phase === 'loading' ? 'idle' : phase,
      context: currentContext.current,
    })
  }, [question, questionAt, questionImages, submittedMode, text, turns, result, referenceResult, error, phase])

  useEffect(() => {
    let cancelled = false
    void fetchDocuments('all')
      .then((list) => {
        if (cancelled) return
        setDocuments(list.filter((document) => document.status === 'ready').slice(0, 8))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!pendingPrompt) return
    setText(pendingPrompt)
    consumePrompt()
    const raf = requestAnimationFrame(() => textareaRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [pendingPrompt, consumePrompt])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        textareaRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    const active = referenceResult ?? result
    if (!active) {
      setSelectedNodeId(null)
      return
    }
    const nodeIds = new Set(active.graph.nodes.map((node) => node.id))
    const focus = active.graph.focus && nodeIds.has(active.graph.focus)
      ? active.graph.focus
      : null
    setSelectedNodeId(focus)
  }, [result, referenceResult])

  useEffect(() => {
    if (highlightedEvidence) evidenceRefs.current.get(highlightedEvidence)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [highlightedEvidence, referenceResult])

  const examples = PROMPT_EXAMPLES.filter((example) => example.mode === mode)
  const placeholder =
    mode === 'ask'
      ? '输入维修问题，查询相关条款和原文依据'
      : '粘贴事件经过：机型、现象、实测值、已检查结果'
  const loading = phase === 'loading'
  const loadingStatus = progressLabel
  const addImages = (files: File[]) => {
    const images = files.filter((file) => file.type.startsWith('image/'))
    if (!images.length) return
    void readImageFiles(images)
      .then((items) => setAttachments((old) => [...old, ...items]))
      .catch(() => setError('图片读取失败'))
  }
  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files)
    if (!files.some((file) => file.type.startsWith('image/'))) return
    event.preventDefault()
    addImages(files)
  }
  const contextChars =
    turns.reduce((sum, turn) => sum + turn.question.length + fullAnswerText(turn.result).length, 0) +
    (question?.length ?? 0) +
    (result ? fullAnswerText(result).length : 0) +
    text.length

  useEffect(() => {
    latestTurnRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [question])

  const runQuery = (value: string, requestMode: 'ask' | 'risk', fresh = false, images: AskImage[] = []) => {
    const query = value.trim()
    if (!query) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    if (!fresh && !editing.current && result && question) {
      setTurns((old) => [...old, { question, at: questionAt, result, images: questionImages }])
      const history = [
        ...turns.map((turn) => ({
          query: turn.result.context_query ?? turn.question,
          answer: fullAnswerText(turn.result),
          mode: turn.result.mode,
        })),
        {
          query: result.context_query ?? result.query,
          answer: fullAnswerText(result),
          mode: result.mode,
        },
      ]
      currentContext.current = {
        query: result.context_query ?? result.query,
        answer: fullAnswerText(result),
        references: result.evidence.map((e) => ({ id: e.id, label: `${e.document_name} · ${e.source}` })),
        actual_query: result.actual_query,
        history,
      }
    }
    editing.current = false
    setQuestion(query)
    setQuestionImages(images)
    setQuestionAt(Date.now())
    setSubmittedMode(requestMode)
    setText('')
    setResult(null)
    setReferenceResult(null)
    setError(null)
    setProgressLabel('正在理解问题…')
    setPhase('loading')
    setHighlightedEvidence(null)
    setSelectedNodeId(null)
    void askQuestion(query, requestMode, controller.signal, fresh, currentContext.current, images.map((image) => image.dataUrl), setProgressLabel)
      .then((payload) => {
        if (controller.signal.aborted) return
        setResult(payload)
        setPhase('ready')
        if (images.length) setAttachments([])
      })
      .catch((reason) => {
        if (controller.signal.aborted) return
        setError(errorMessage(reason))
        setPhase('error')
      })
  }

  const submit = () => {
    if (loading) return
    runQuery(text, mode, false, attachments)
  }

  const retry = () => {
    if (!question || loading) return
    runQuery(question, submittedMode, true, questionImages)
  }

  const newChat = () => {
    abortRef.current?.abort()
    setQuestion(null)
    setTurns([])
    setReferenceResult(null)
    currentContext.current = undefined
    editing.current = false
    setQuestionAt(null)
    setResult(null)
    setError(null)
    setPhase('idle')
    setHighlightedEvidence(null)
    setSelectedNodeId(null)
    setText('')
    setAttachments([])
    setQuestionImages([])
    setPreviewImage(null)
    useAskSessionStore.getState().reset()
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const copyQuestion = async () => {
    if (!question) return
    let copiedOk = false
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(question)
        copiedOk = true
      } catch {
        copiedOk = false
      }
    }
    if (!copiedOk) {
      const area = document.createElement('textarea')
      area.value = question
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      try {
        copiedOk = document.execCommand('copy')
      } catch {
        copiedOk = false
      }
      document.body.removeChild(area)
    }
    if (!copiedOk) return
    setCopied(true)
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
  }

  const editQuestion = () => {
    if (!question || loading) return
    setText(question)
    editing.current = true
    setCopied(false)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const focusEvidence = (id: string, source = result) => {
    setReferenceResult(source)
    setHighlightedEvidence(id)
    const element = evidenceRefs.current.get(id)
    element?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

  const registerEvidenceRow = useCallback((id: string, element: HTMLAnchorElement | null) => {
    if (element) evidenceRefs.current.set(id, element)
    else evidenceRefs.current.delete(id)
  }, [])

  const onComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-5 pt-4 sm:px-6 lg:px-8">
      <div className="mx-auto flex min-h-0 w-full max-w-[1500px] flex-1 flex-col gap-4">
        <header>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.025em] text-foreground">
            智能问答和风险研判
          </h1>
        </header>

        <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1.75fr)_minmax(340px,1fr)]">
          <section className="flex min-h-[580px] min-w-0 flex-col overflow-hidden rounded-[16px] border border-border bg-background lg:min-h-0">
            <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border px-4 sm:px-5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="size-2 rounded-full bg-success" aria-hidden="true" />
                <h2 className="truncate text-[16px] font-medium text-foreground">问答工作区</h2>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={newChat}
                  disabled={!question}
                  title={question ? '开始新对话' : '当前没有会话'}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[14px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                >
                  <RotateCcw size={14} strokeWidth={1.8} />
                  新对话
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]">
              {question ? (
                <div className="flex flex-col gap-4 p-4 sm:p-5">
                  {turns.map((turn, index) => (
                    <div key={index} className="flex flex-col gap-4">
                      <div className="ml-auto max-w-[88%] rounded-[14px] rounded-br-[4px] bg-primary-soft px-4 py-3">
                        <p className="whitespace-pre-wrap text-[15px] leading-[1.65] text-foreground">{turn.question}</p>
                        <QuestionImages images={turn.images} onPreview={setPreviewImage} />
                        <p className="mt-1 text-right text-[12px] text-muted">{formatQuestionTime(turn.at)}</p>
                      </div>
                      <MemoizedAnswerCard key={turn.at ?? index} result={turn.result} onCitation={(id) => focusEvidence(id, turn.result)} />
                    </div>
                  ))}
                  <div ref={latestTurnRef} className="ml-auto flex max-w-[88%] flex-col items-end gap-1.5">
                    <div className="rounded-[14px] rounded-br-[4px] bg-primary-soft px-4 py-3">
                      <p className="whitespace-pre-wrap text-[15px] leading-[1.65] text-foreground">
                        {question}
                      </p>
                      <QuestionImages images={questionImages} onPreview={setPreviewImage} />
                    </div>
                    <div className="flex items-center gap-0.5">
                      <span className="mr-1 text-[12px] tabular-nums text-muted">
                        {formatQuestionTime(questionAt)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyQuestion()}
                        title={copied ? '已复制' : '复制提问'}
                        aria-label={copied ? '已复制提问' : '复制提问'}
                        className="grid size-6 place-items-center rounded-[6px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
                      >
                        {copied ? <Check size={13} strokeWidth={2} /> : <Copy size={13} strokeWidth={1.8} />}
                      </button>
                      <button
                        type="button"
                        onClick={editQuestion}
                        disabled={loading}
                        title="编辑提问"
                        aria-label="编辑提问"
                        className="grid size-6 place-items-center rounded-[6px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-40"
                      >
                        <Pencil size={13} strokeWidth={1.8} />
                      </button>
                    </div>
                  </div>

                  {loading ? (
                    <LoadingCard mode={submittedMode} status={loadingStatus} />
                  ) : error ? (
                    <ErrorCard message={error} onRetry={retry} />
                  ) : result ? (
                    <MemoizedAnswerCard key={questionAt ?? result.query} result={result} onCitation={(id) => focusEvidence(id, result)} />
                  ) : null}
                </div>
              ) : (
                <div className="relative flex h-full min-h-[420px] flex-col items-center justify-center px-6 py-12 text-center">
                  <div className="relative flex w-full flex-col items-center">
                    <span className="grid size-14 place-items-center rounded-[17px] border border-primary/20 bg-background/85 text-primary shadow-[0_2px_8px_rgba(0,0,0,0.04)] backdrop-blur-sm">
                      {mode === 'ask' ? <Sparkles size={24} strokeWidth={1.6} /> : <AlertTriangle size={24} strokeWidth={1.6} />}
                    </span>
                    <h2 className="mt-5 text-[20px] font-semibold tracking-[-0.01em] text-foreground">
                      {mode === 'ask' ? '输入维修问题' : '输入事件描述'}
                    </h2>
                    <p className="mt-2 max-w-[540px] text-[14px] leading-[1.7] text-muted">
                      {mode === 'ask'
                        ? '解答维修资料中的依据、限值、任务号和程序问题，回答带原文页码与证据。'
                        : '根据事件描述、实测值和已检查结果，研判风险、可能原因与处置参考。'}
                    </p>
                    <div className="mt-7 flex items-center gap-3 text-[15px] font-medium text-foreground-secondary">
                      <span className="h-px w-8 bg-border" aria-hidden="true" />
                      <span>{mode === 'ask' ? '工程问答示例' : '风险研判示例'}</span>
                      <span className="h-px w-8 bg-border" aria-hidden="true" />
                    </div>
                    <div className="mt-3 grid w-full max-w-[720px] gap-3 sm:grid-cols-3">
                      {examples.map((example) => (
                        <button
                          key={example.label}
                          type="button"
                          title={example.text}
                          onClick={() => runQuery(example.text, example.mode)}
                          className="group flex min-h-[150px] flex-col justify-between rounded-[14px] border border-border bg-background/85 p-4 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] backdrop-blur-sm transition-all duration-200 ease-apple hover:-translate-y-0.5 hover:border-primary/30 hover:bg-background hover:shadow-[0_8px_24px_rgba(0,0,0,0.06)]"
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span className="rounded-full bg-primary-soft/65 px-2 py-0.5 text-[11px] font-medium text-primary">
                              {example.tag}
                            </span>
                            <ArrowRight
                              size={14}
                              className="shrink-0 text-muted opacity-0 transition-all duration-200 ease-apple group-hover:translate-x-0.5 group-hover:text-primary group-hover:opacity-100"
                            />
                          </span>
                          <span className="mt-3 flex flex-col">
                            <span className="text-[14px] font-semibold leading-[1.45] text-foreground">
                              {example.label}
                            </span>
                            <span className="mt-1.5 line-clamp-2 text-[13px] leading-[1.55] text-muted">
                              {example.description}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="shrink-0 border-t border-border bg-background p-3 sm:p-4">
              <div className="rounded-[14px] border border-border-strong bg-background">
                <div className="flex min-h-[44px] items-center justify-between gap-3 border-b border-border/70 px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="shrink-0 text-[14px] text-muted">模式切换</span>
                    <ModeSwitch value={mode} onChange={setMode} />
                  </div>
                  <span className="hidden truncate text-right text-[14px] text-muted sm:block">
                    {mode === 'risk' ? '描述事件，研判风险与处置参考' : '查手册、找依据，解答您的问题'}
                  </span>
                </div>
                {attachments.length ? (
                  <div className="flex flex-wrap gap-2 border-b border-border/70 px-3 py-2">
                    {attachments.map((image) => (
                      <div key={image.id} className="group relative size-14 overflow-hidden rounded-[8px] border border-border bg-surface">
                        <img src={image.dataUrl} alt={image.name} className="size-full object-cover" />
                        <button
                          type="button"
                          onClick={() => setAttachments((old) => old.filter((item) => item.id !== image.id))}
                          title="删除图片"
                          aria-label={`删除图片 ${image.name}`}
                          className="absolute right-1 top-1 grid size-5 place-items-center rounded-full bg-black/65 text-white opacity-90 transition-colors hover:bg-black/80"
                        >
                          <X size={12} strokeWidth={2.2} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <textarea
                  ref={textareaRef}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={onComposerKeyDown}
                  onPaste={handlePaste}
                  placeholder={placeholder}
                  rows={2}
                  disabled={loading}
                  aria-label={mode === 'risk' ? '输入事件描述' : '输入维修问题'}
                  className="block min-h-[60px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-[15px] leading-[1.65] text-foreground outline-none placeholder:text-muted disabled:cursor-not-allowed disabled:opacity-60"
                />
                <div className="flex items-center justify-between gap-3 px-3 pb-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      multiple
                      className="hidden"
                      onChange={(event) => {
                        addImages(Array.from(event.target.files ?? []))
                        event.currentTarget.value = ''
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={loading}
                      title="添加图片"
                      aria-label="添加图片"
                      className="grid size-8 shrink-0 place-items-center rounded-full border border-border bg-background text-muted transition-colors hover:border-primary/35 hover:bg-primary-soft hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Plus size={16} strokeWidth={2} />
                    </button>
                    <span className="truncate text-[14px] text-muted">
                      {loading ? loadingStatus : result ? '可继续追问或更正条件' : 'Enter 发送 · Shift+Enter 换行'}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <ContextMeter chars={contextChars} />
                    <Button
                      size="sm"
                      onClick={submit}
                      disabled={!text.trim() || loading}
                      title={loading ? '正在分析' : '检索证据并生成回答'}
                    >
                      {loading ? (
                        <>
                          分析中
                          <LoaderCircle size={14} className="animate-spin" />
                        </>
                      ) : (
                        <>
                          {mode === 'risk' ? '发起研判' : '发送提问'}
                          <ArrowUp size={14} strokeWidth={2} />
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <aside className="grid min-h-0 gap-4 lg:grid-rows-[minmax(240px,0.9fr)_minmax(320px,1.15fr)]">
            <MemoizedReferencePanel
              result={referenceResult ?? result}
              documents={documents}
              loading={loading}
              loadingLabel={loadingStatus}
              highlightedId={highlightedEvidence}
              registerRow={registerEvidenceRow}
              onFocus={setHighlightedEvidence}
            />
            <MemoizedGraphPanel
              result={referenceResult ?? result}
              selectedNodeId={selectedNodeId}
              loading={loading}
              loadingLabel={loadingStatus}
              onSelectNode={setSelectedNodeId}
            />
          </aside>
        </div>
      </div>
      {previewImage ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6"
          role="dialog"
          aria-modal="true"
          aria-label="查看图片"
          onClick={() => setPreviewImage(null)}
        >
          <button
            type="button"
            onClick={() => setPreviewImage(null)}
            aria-label="关闭图片"
            className="absolute right-5 top-5 grid size-9 place-items-center rounded-full bg-black/60 text-white transition-colors hover:bg-black/80"
          >
            <X size={20} strokeWidth={2} />
          </button>
          <img
            src={previewImage.dataUrl}
            alt={previewImage.name}
            className="max-h-[88vh] max-w-[88vw] rounded-[10px] object-contain shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      ) : null}
    </div>
  )
}
