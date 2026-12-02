import { useEffect, useState } from 'react'
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Circle,
  Clock3,
  LoaderCircle,
  RefreshCw,
  Sparkles,
} from 'lucide-react'
import {
  fetchAnalysisSummary,
  fetchDocumentAnalysis,
  type AnalysisEntity,
  type AnalysisFact,
  type AnalysisPayload,
  type AnalysisRelation,
  type AnalysisSummary,
  type LibraryDocument,
} from '../features/library/api'
import { cn } from '../lib/cn'

const STATUS_TEXT: Record<string, string> = {
  pending: '待解析',
  parsing: '解析中',
  ready: '已建图',
  error: '解析失败',
}

const KIND_TEXT: Record<string, string> = {
  technical: '技术',
  history: '历史',
}

function formatBytes(bytes: number): string {
  if (!bytes) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatOf(fileName: string): string {
  const suffix = fileName.split('.').pop()?.toLowerCase() ?? ''
  return (
    { pdf: 'PDF', doc: 'Word', docx: 'Word', xls: 'Excel', xlsx: 'Excel' }[suffix] ??
    (suffix ? suffix.toUpperCase() : '—')
  )
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-col items-center justify-center px-3 py-3 text-center">
      <p className="text-[12px] text-muted">{label}</p>
      <p className="mt-1.5 text-[20px] font-semibold leading-none text-foreground tabular-nums">
        {value}
      </p>
    </div>
  )
}

function ProgressRing({ value }: { value: number }) {
  const radius = 20
  const circumference = 2 * Math.PI * radius
  return (
    <svg viewBox="0 0 52 52" className="size-[56px] shrink-0 -rotate-90" aria-hidden="true">
      <circle
        cx="26"
        cy="26"
        r={radius}
        fill="none"
        stroke="var(--color-border-strong)"
        strokeWidth="4"
      />
      <circle
        cx="26"
        cy="26"
        r={radius}
        fill="none"
        stroke="var(--color-primary)"
        strokeWidth="4"
        strokeLinecap="round"
        strokeDasharray={`${(circumference * Math.min(100, Math.max(0, value))) / 100} ${circumference}`}
      />
    </svg>
  )
}

function formatParsedAt(value: string): string {
  return value ? value.slice(5, 16) : ''
}

export function AnalysisOverview({
  documents,
  onSelectDocument,
}: {
  documents: LibraryDocument[]
  onSelectDocument?: (document: LibraryDocument) => void
}) {
  const [summary, setSummary] = useState<AnalysisSummary | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetchAnalysisSummary()
      .then((value) => {
        if (!cancelled) setSummary(value)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '统计加载失败')
      })
    return () => {
      cancelled = true
    }
  }, [])

  const total = summary?.documents ?? documents.length
  const ready = summary?.ready ?? documents.filter((document) => document.status === 'ready').length
  const parsing = summary?.parsing ?? documents.filter((document) => document.status === 'parsing').length
  const pending = summary?.pending ?? documents.filter((document) => document.status === 'pending').length
  const failed = summary?.error ?? documents.filter((document) => document.status === 'error').length
  const progress = total ? Math.round((ready / total) * 100) : 0
  const completed = documents
    .filter((document) => document.status === 'ready')
    .sort((a, b) => b.parsed_at.localeCompare(a.parsed_at))
  const segments = [
    { key: 'ready', value: ready, className: 'bg-success' },
    { key: 'parsing', value: parsing, className: 'bg-primary' },
    { key: 'error', value: failed, className: 'bg-danger' },
  ].filter((segment) => segment.value > 0)
  const legend = [
    { key: 'ready', label: '已建图', value: ready, dot: 'bg-success' },
    { key: 'parsing', label: '解析中', value: parsing, dot: 'bg-primary' },
    { key: 'pending', label: '待解析', value: pending, dot: 'bg-muted/50' },
    { key: 'error', label: '失败', value: failed, dot: 'bg-danger' },
  ].filter((item) => item.value > 0)

  return (
    <div className="right-panel-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4">
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-medium text-foreground">解析概览</h3>
        <span className="rounded-full border border-border bg-surface-hover/60 px-2.5 py-1 text-[12px] text-foreground-secondary">
          全部资料
        </span>
      </div>

      <div className="mt-3 rounded-[12px] border border-border bg-gradient-to-br from-primary/[0.07] via-background to-background p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[13px] text-muted">知识库解析进度</p>
            <p className="mt-1.5 text-[28px] font-semibold leading-none text-foreground tabular-nums">
              {progress}
              <span className="text-[14px] font-normal text-muted">%</span>
            </p>
            <p className="mt-1.5 text-[12px] text-muted">
              {ready} / {total} 份已建图
            </p>
          </div>
          <ProgressRing value={progress} />
        </div>
        <div className="mt-3 flex h-1.5 overflow-hidden rounded-full bg-surface-hover">
          {segments.map((segment) => (
            <span
              key={segment.key}
              className={segment.className}
              style={{ width: `${(segment.value / Math.max(1, total)) * 100}%` }}
            />
          ))}
        </div>
        {legend.length ? (
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
            {legend.map((item) => (
              <span key={item.key} className="flex items-center gap-1 text-[12px] text-muted">
                <span className={cn('size-1.5 rounded-full', item.dot)} />
                {item.label} {item.value}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 grid grid-cols-3 divide-x divide-border rounded-[9px] border border-border bg-background">
        <Metric label="原子事实" value={summary?.atomic_knowledge ?? 0} />
        <Metric label="实体" value={summary?.entities ?? 0} />
        <Metric label="关系" value={summary?.triples ?? 0} />
      </div>

      {error ? <p className="mt-3 text-[12px] text-danger">{error}</p> : null}

      <div className="mt-4 flex items-center justify-between">
        <p className="text-[14px] font-medium text-foreground">已解析资料</p>
        <span className="text-[11px] tabular-nums text-muted">
          {completed.length ? `${completed.length} 份` : '暂无'}
        </span>
      </div>
      <div className="mt-1">
        {completed.map((document) => (
          <button
            key={document.code}
            type="button"
            onClick={() => onSelectDocument?.(document)}
            className="flex w-full items-start gap-2 rounded-[7px] border border-transparent px-2 py-2 text-left transition-colors hover:border-border hover:bg-surface-hover"
          >
            <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-success" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] text-foreground">
                {document.file_name}
              </span>
              <span className="mt-0.5 block text-[11px] text-muted">
                {document.atomic_count} 条事实
                {document.parsed_at ? ` · ${formatParsedAt(document.parsed_at)}` : ''}
              </span>
            </span>
            {onSelectDocument ? (
              <ArrowUpRight size={13} className="mt-0.5 shrink-0 text-muted" />
            ) : null}
          </button>
        ))}
        {!completed.length ? (
          <p className="rounded-[7px] border border-dashed border-border px-3 py-3 text-[13px] leading-[1.5] text-muted">
            解析完成的资料会在这里出现。
          </p>
        ) : null}
      </div>
    </div>
  )
}

function StatusCard({
  document,
  progress,
  stage,
}: {
  document: LibraryDocument
  progress: number
  stage: string
}) {
  const status = document.status
  const statusText = STATUS_TEXT[status] ?? status
  const icon =
    status === 'parsing' ? (
      <LoaderCircle size={18} className="animate-spin text-primary" />
    ) : status === 'ready' ? (
      <CheckCircle2 size={18} className="text-success" />
    ) : status === 'error' ? (
      <AlertCircle size={18} className="text-danger" />
    ) : (
      <Clock3 size={18} className="text-muted" />
    )
  return (
    <div
      className={cn(
        'mt-3 rounded-[10px] border px-3 py-2.5',
        status === 'error'
          ? 'border-danger/20 bg-danger/6'
          : status === 'ready'
            ? 'border-success/20 bg-success/6'
            : status === 'parsing'
              ? 'border-primary/20 bg-primary/6'
              : 'border-border bg-surface',
      )}
    >
      <div className="flex items-center gap-2">
        {icon}
        <span className="text-[13px] font-medium text-foreground">{statusText}</span>
        {status === 'parsing' ? (
          <span className="ml-auto text-[12px] tabular-nums text-primary">{progress}%</span>
        ) : null}
      </div>
      {status === 'parsing' ? (
        <>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-primary/12">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
              style={{ width: `${Math.max(2, progress)}%` }}
            />
          </div>
          <p className="mt-1.5 text-[11px] text-muted">{stage || '正在处理'}</p>
        </>
      ) : status === 'error' ? (
        <p className="mt-1.5 break-words text-[11px] leading-[1.5] text-danger">
          {document.error || '解析失败'}
        </p>
      ) : status === 'ready' && document.parsed_at ? (
        <p className="mt-1.5 text-[11px] text-muted">完成于 {document.parsed_at}</p>
      ) : (
        <p className="mt-1.5 text-[11px] text-muted">尚未生成知识结果</p>
      )}
    </div>
  )
}

function Pipeline({ document, progress }: { document: LibraryDocument; progress: number }) {
  const status = document.status
  const steps = [
    { label: '文件上传', threshold: 1 },
    { label: '文档解析', threshold: 20 },
    { label: '知识抽取', threshold: 75 },
    { label: '图谱构建', threshold: 100 },
  ]
  return (
    <div className="mt-4">
      <p className="text-[12px] font-medium text-foreground">知识处理流程</p>
      <div className="mt-2 space-y-2">
        {steps.map((step) => {
          const done =
            step.label === '文件上传' ||
            status === 'ready' ||
            (status === 'parsing' && progress >= step.threshold)
          const active = status === 'parsing' && !done
          return (
            <div key={step.label} className="flex items-center gap-2 text-[12px]">
              {done ? (
                <CheckCircle2 size={14} className="text-success" />
              ) : active ? (
                <LoaderCircle size={14} className="animate-spin text-primary" />
              ) : (
                <Circle size={14} className="text-muted/50" />
              )}
              <span className={done || active ? 'text-foreground' : 'text-muted'}>
                {step.label}
              </span>
              <span className="ml-auto text-[11px] text-muted">
                {done ? '已完成' : active ? '进行中' : '未开始'}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function FactsList({ facts }: { facts: AnalysisFact[] }) {
  if (!facts.length) return <p className="py-4 text-center text-[12px] text-muted">暂无原子事实</p>
  return (
    <div className="divide-y divide-border/60">
      {facts.map((fact) => (
        <div key={fact.atomic_id} className="py-2.5">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                'rounded-[3px] px-1.5 py-0.5 text-[10px] leading-none',
                fact.kind === 'history'
                  ? 'bg-warning/10 text-warning'
                  : 'bg-primary/8 text-primary',
              )}
            >
              {KIND_TEXT[fact.kind] ?? '技术'}
            </span>
            <span className="truncate text-[11px] text-muted">{fact.source}</span>
          </div>
          <p className="mt-1.5 break-words text-[12px] leading-[1.6] text-foreground">
            {fact.fact}
          </p>
        </div>
      ))}
    </div>
  )
}

function EntitiesList({ entities }: { entities: AnalysisEntity[] }) {
  if (!entities.length) return <p className="py-4 text-center text-[12px] text-muted">暂无实体</p>
  return (
    <div className="divide-y divide-border/60">
      {entities.map((entity) => (
        <div key={entity.id} className="flex items-start gap-2 py-2">
          <span className="mt-1 size-1.5 shrink-0 rounded-full bg-primary" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12px] font-medium text-foreground">{entity.name}</p>
            <p className="mt-0.5 line-clamp-2 text-[11px] leading-[1.5] text-muted">
              {entity.description || entity.type}
            </p>
          </div>
          <span className="shrink-0 text-[10px] text-muted">{entity.type}</span>
        </div>
      ))}
    </div>
  )
}

function RelationsList({ relations }: { relations: AnalysisRelation[] }) {
  if (!relations.length)
    return <p className="py-4 text-center text-[12px] text-muted">暂无关系</p>
  return (
    <div className="divide-y divide-border/60">
      {relations.map((relation) => (
        <div
          key={relation.triple_id}
          className="flex flex-col gap-1 py-2 text-[12px] text-foreground"
        >
          <div className="flex flex-wrap items-center gap-1">
            <span>{relation.subject}</span>
            <span
              className="rounded-[3px] bg-primary/8 px-1.5 py-0.5 text-[10px] text-primary"
              title={relation.definition || relation.relation}
            >
              {relation.relation}
            </span>
            <span>{relation.object}</span>
          </div>
          {relation.definition && relation.definition !== relation.relation ? (
            <p className="pl-0.5 text-[11px] leading-[1.45] text-muted">{relation.definition}</p>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function DocumentAnalysisPanel({
  document,
  onRequestParse,
}: {
  document: LibraryDocument
  onRequestParse: (document: LibraryDocument) => void
}) {
  const [data, setData] = useState<AnalysisPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [resultTab, setResultTab] = useState<'facts' | 'entities' | 'relations'>('facts')

  useEffect(() => {
    setResultTab('facts')
  }, [document.code])

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    const load = () => {
      fetchDocumentAnalysis(document.code)
        .then((payload) => {
          if (cancelled) return
          setData(payload)
          setError(null)
          if (payload.document.status === 'parsing') {
            timer = window.setTimeout(load, 650)
          }
        })
        .catch((err) => {
          if (cancelled) return
          setError(err instanceof Error ? err.message : '解析信息加载失败')
          if (document.status === 'parsing') {
            timer = window.setTimeout(load, 900)
          }
        })
    }
    load()
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
  }, [document.code, document.status])

  const info =
    data?.document.status === 'parsing' && document.status === 'parsing'
      ? { ...document, progress: data.document.progress, stage: data.document.stage }
      : data?.document.status === 'ready' && document.status !== 'parsing'
        ? data.document
        : document
  const status = info.status
  const progress = info.progress ?? 0
  const facts = data?.facts ?? []
  const entities = data?.entities ?? []
  const relations = data?.relations ?? []
  const resultCount =
    resultTab === 'facts' ? facts.length : resultTab === 'entities' ? entities.length : relations.length

  return (
    <div className="right-panel-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="px-4 pt-4">
        <h3 className="break-words text-[13px] font-medium leading-[1.5] text-foreground">
          {info.file_name}
        </h3>
        <p className="mt-1 text-[11px] text-muted">
          {formatOf(info.file_name)} · {formatBytes(info.size_bytes)}
          {info.pages > 0 ? ` · ${info.pages} 页` : ''}
        </p>

        <StatusCard document={info} progress={progress} stage={info.stage} />
        <Pipeline document={info} progress={progress} />

        <button
          type="button"
          disabled={status === 'parsing'}
          onClick={() => onRequestParse(info)}
          className={cn(
            'mt-4 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-[8px] text-[13px] font-medium transition-colors',
            status === 'parsing'
              ? 'cursor-not-allowed bg-surface-hover text-muted'
              : status === 'ready'
                ? 'border border-border-strong bg-background text-foreground hover:bg-surface-hover'
                : 'bg-primary text-primary-foreground hover:bg-primary-hover',
          )}
        >
          {status === 'parsing' ? (
            <>
              <LoaderCircle size={14} className="animate-spin" />
              解析中…
            </>
          ) : status === 'ready' ? (
            <>
              <RefreshCw size={14} strokeWidth={1.8} />
              重新解析
            </>
          ) : (
            <>
              <Sparkles size={14} strokeWidth={1.8} />
              {status === 'error' ? '重试解析' : '开始解析'}
            </>
          )}
        </button>

        {error ? <p className="mt-3 text-[12px] text-danger">{error}</p> : null}
      </div>

      <div className="mt-5 border-t border-border px-4 pb-5 pt-3">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[12px] font-medium text-foreground">抽取结果</p>
          {status === 'ready' ? (
            <span
              className="flex items-center gap-1.5 whitespace-nowrap text-[12px] tabular-nums text-foreground-secondary"
              title="当前资料的抽取数量"
            >
              <span>
                <span className="font-semibold text-foreground">{facts.length}</span> 事实
              </span>
              <span className="text-border-strong" aria-hidden="true">
                ·
              </span>
              <span>
                <span className="font-semibold text-foreground">{entities.length}</span> 实体
              </span>
              <span className="text-border-strong" aria-hidden="true">
                ·
              </span>
              <span>
                <span className="font-semibold text-foreground">{relations.length}</span> 关系
              </span>
            </span>
          ) : (
            <span className="whitespace-nowrap text-[11px] text-muted">尚未生成</span>
          )}
        </div>
        {status === 'ready' ? (
          <>
            <div className="mt-2 grid grid-cols-3 border-b border-border">
              {(
                [
                  ['facts', '原子事实'],
                  ['entities', '实体'],
                  ['relations', '关系'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setResultTab(key)}
                  className={cn(
                    'relative flex items-center justify-center pb-2 text-[12px] transition-colors',
                    resultTab === key ? 'text-foreground' : 'text-muted hover:text-foreground',
                  )}
                >
                  {label}
                  {resultTab === key ? (
                    <span className="absolute inset-x-0 bottom-0 h-[2px] bg-primary" />
                  ) : null}
                </button>
              ))}
            </div>
            <div className="mt-1">
              {resultTab === 'facts' ? (
                <FactsList facts={facts} />
              ) : resultTab === 'entities' ? (
                <EntitiesList entities={entities} />
              ) : (
                <RelationsList relations={relations} />
              )}
            </div>
            {resultCount === 0 ? (
              <p className="pb-2 text-center text-[11px] text-muted">暂无内容</p>
            ) : null}
          </>
        ) : status === 'parsing' ? (
          <p className="mt-3 text-[12px] leading-[1.6] text-muted">
            解析完成后显示原子事实与图谱节点。
          </p>
        ) : (
          <p className="mt-3 text-[12px] leading-[1.6] text-muted">
            点击上方按钮开始解析。
          </p>
        )}
      </div>
    </div>
  )
}
