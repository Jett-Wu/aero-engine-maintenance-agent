import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  Check,
  MessageSquare,
  ScanLine,
  UploadCloud,
  type LucideIcon,
} from 'lucide-react'
import { BRAND } from '../branding'
import { BrandMark } from '../components/BrandMark'
import { formatCount } from '../features/knowledge/api'
import {
  fetchAnalysisSummary,
  type AnalysisSummary,
} from '../features/library/api'
import { usePageTitle } from '../hooks/usePageTitle'
import { cn } from '../lib/cn'
import { useAppStore } from '../store/appStore'

type Stage = 'upload' | 'parse' | 'ask'
type StepState = 'done' | 'current' | 'todo'

const STAGE_CTA: Record<Stage, { label: string; to: string }> = {
  upload: { label: '上传资料', to: '/library' },
  parse: { label: '查看解析进度', to: '/library' },
  ask: { label: '开始提问', to: '/ask' },
}

function stageOf(summary: AnalysisSummary | null): Stage {
  if (!summary || summary.documents === 0) return 'upload'
  if (summary.ready === 0) return 'parse'
  return 'ask'
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[24px] font-semibold leading-none tracking-[-0.01em] tabular-nums text-foreground">
        {value}
      </p>
      <p className="mt-1.5 text-[14px] text-muted">{label}</p>
    </div>
  )
}

export function HomePage() {
  usePageTitle('首页')
  const health = useAppStore((state) => state.health)
  const healthState = useAppStore((state) => state.healthState)
  const [summary, setSummary] = useState<AnalysisSummary | null>(null)

  useEffect(() => {
    let cancelled = false
    void fetchAnalysisSummary()
      .then((data) => {
        if (!cancelled) setSummary(data)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const documents = summary?.documents ?? 0
  const ready = summary?.ready ?? 0
  const parsing = summary?.parsing ?? 0
  const pending = summary?.pending ?? 0
  const hasDocuments = documents > 0
  const hasReady = ready > 0
  const stage = stageOf(summary)
  const primary = STAGE_CTA[stage]
  const progress = documents ? Math.round((ready / documents) * 100) : 0
  const knowledge = healthState === 'ready' && health ? formatCount(health.graph.atomic_knowledge) : '—'
  const entities = healthState === 'ready' && health ? formatCount(health.graph.entities) : '—'
  const relations = healthState === 'ready' && health ? formatCount(health.graph.triples) : '—'

  const steps: Array<{
    icon: LucideIcon
    title: string
    description: string
    detail: string
    action: string
    to: string
    state: StepState
  }> = [
    {
      icon: UploadCloud,
      title: '上传维修资料',
      description: '支持 PDF、Word、Excel 资料上传。',
      detail: summary
        ? hasDocuments
          ? `已上传 ${formatCount(documents)} 份资料`
          : '尚未上传资料'
        : '正在读取知识库…',
      action: hasDocuments ? '继续上传' : '上传资料',
      to: '/library',
      state: hasDocuments ? 'done' : 'current',
    },
    {
      icon: ScanLine,
      title: '解析并建立图谱',
      description: '解析资料并自动抽取知识、实体与关系。',
      detail: summary
        ? !hasDocuments
          ? '等待上传资料'
          : parsing + pending > 0
            ? `已解析 ${formatCount(ready)} / ${formatCount(documents)} 份 · ${formatCount(parsing + pending)} 份处理中`
            : `已解析 ${formatCount(ready)} 份`
        : '正在读取解析状态…',
      action: '查看解析',
      to: '/library',
      state: !hasDocuments ? 'todo' : hasReady ? 'done' : 'current',
    },
    {
      icon: MessageSquare,
      title: '问答与风险研判',
      description: '回答附原文页码与证据。',
      detail: hasReady
        ? `${entities} 个实体 · ${relations} 条关系`
        : '需先完成资料解析',
      action: hasReady ? '开始提问' : '查看解析',
      to: hasReady ? '/ask' : '/library',
      state: hasReady ? 'current' : 'todo',
    },
  ]

  const statusLabel =
    !summary
      ? '读取中'
      : documents === 0
        ? '空知识库'
        : parsing > 0
          ? '解析中'
          : ready === documents
            ? '已就绪'
            : ready > 0
              ? '部分就绪'
              : '待解析'

  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto">
      <div
        aria-hidden="true"
        className="hero-wash pointer-events-none absolute inset-x-0 top-0 h-[520px]"
      />
      <div className="relative mx-auto w-full max-w-[1180px] px-6 pb-16 pt-[clamp(28px,4.5vh,44px)] sm:px-8">
        <div className="flex items-center gap-4">
          <BrandMark size={84} />
          <div>
            <p className="text-[20px] font-semibold tracking-[-0.01em] text-foreground">{BRAND.name}</p>
            <p className="mt-0.5 max-w-[500px] text-[16px] leading-[1.55] text-muted">
              {BRAND.tagline}
            </p>
          </div>
        </div>

        <div className="mt-10 grid gap-8 lg:grid-cols-[minmax(0,1fr)_410px] lg:items-center">
          <div>
            <h1 className="max-w-[560px] text-display font-semibold leading-[1.18] tracking-[-0.03em] text-foreground">
              以维修资料原文为依据，
              <br className="hidden sm:block" />
              形成可核验的答案。
            </h1>
            <p className="mt-4 max-w-[560px] text-[16px] leading-[1.7] text-foreground-secondary">
              上传维修资料，解析成知识图谱，再基于证据提问。
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-3">
              <Link
                to={primary.to}
                className="inline-flex h-10 items-center gap-2 rounded-field bg-primary px-4 text-[15px] font-medium text-primary-foreground transition-colors duration-150 ease-apple hover:bg-primary-hover"
              >
                {primary.label}
                <ArrowRight size={16} strokeWidth={1.8} />
              </Link>
              <Link
                to="/help"
                className="inline-flex h-10 items-center rounded-field border border-border-strong bg-background px-4 text-[15px] font-medium text-foreground transition-colors duration-150 ease-apple hover:bg-surface-hover"
              >
                查看使用指南
              </Link>
            </div>
          </div>

          <aside className="rounded-[16px] border border-border bg-background/90 p-6 shadow-[var(--shadow-sm)]">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[15px] font-medium text-foreground">知识库概况</h2>
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 text-[14px]',
                  statusLabel === '已就绪' ? 'text-success' : 'text-muted',
                )}
              >
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    statusLabel === '已就绪'
                      ? 'bg-success'
                      : parsing > 0
                        ? 'bg-primary'
                        : 'bg-muted',
                  )}
                />
                {statusLabel}
              </span>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-x-8 gap-y-5">
              <Metric label="资料" value={summary ? formatCount(documents) : '—'} />
              <Metric label="已解析" value={summary ? formatCount(ready) : '—'} />
              <Metric label="知识条目" value={knowledge} />
              <Metric label="实体" value={entities} />
            </div>

            <div className="mt-5">
              <div className="flex items-center justify-between text-[14px] text-muted">
                <span>解析进度</span>
                <span className="tabular-nums">{summary ? `${progress}%` : '—'}</span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-hover">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300 ease-apple"
                  style={{ width: `${summary ? progress : 0}%` }}
                />
              </div>
              {summary && parsing + pending > 0 ? (
                <p className="mt-2 text-[14px] text-muted">
                  {formatCount(parsing + pending)} 份资料还在处理中
                </p>
              ) : null}
            </div>

            <Link
              to="/library"
              className="mt-5 inline-flex items-center gap-1 text-[14px] font-medium text-primary hover:underline"
            >
              管理文档库
              <ArrowRight size={14} />
            </Link>
          </aside>
        </div>

        <section className="mt-14" aria-labelledby="start-steps">
          <h2 id="start-steps" className="text-[20px] font-semibold text-foreground">
            使用流程
          </h2>

          <div className="mt-4 grid gap-3 md:grid-cols-3">
            {steps.map((step, index) => {
              const Icon = step.icon
              const active = step.state === 'current'
              const done = step.state === 'done'
              return (
                <article
                  key={step.title}
                  className={cn(
                    'flex min-h-[220px] flex-col rounded-[14px] border bg-background p-6 text-left transition-colors',
                    active
                      ? 'border-primary/45 bg-primary-soft/35'
                      : 'border-border hover:border-border-strong',
                  )}
                >
                  <div className="flex w-full items-center justify-between">
                    <span
                      className={cn(
                        'grid size-8 place-items-center rounded-full text-[14px] font-semibold tabular-nums',
                        active
                          ? 'bg-primary text-primary-foreground'
                          : done
                            ? 'bg-primary-soft text-primary'
                            : 'bg-surface text-muted',
                      )}
                    >
                      {done ? <Check size={14} strokeWidth={2.2} /> : `0${index + 1}`}
                    </span>
                    <span
                      className={cn(
                        'text-[14px]',
                        active ? 'text-primary' : done ? 'text-success' : 'text-muted',
                      )}
                    >
                      {active ? '当前步骤' : done ? '已完成' : '待开始'}
                    </span>
                  </div>
                  <Icon
                    size={24}
                    strokeWidth={1.7}
                    className={cn('mt-5', active ? 'text-primary' : 'text-muted')}
                  />
                  <h3 className="mt-3 text-[17px] font-medium text-foreground">{step.title}</h3>
                  <p className="mt-1.5 max-w-[310px] text-[14px] leading-[1.55] text-foreground-secondary">
                    {step.description}
                  </p>
                  <p className="mt-3 text-[14px] text-muted">{step.detail}</p>
                  <Link
                    to={step.to}
                    className={cn(
                      'mt-auto inline-flex items-center gap-1 pt-5 text-[14px] font-medium',
                      active ? 'text-primary' : 'text-foreground-secondary hover:text-foreground',
                    )}
                  >
                    {step.action}
                    <ArrowRight size={14} />
                  </Link>
                </article>
              )
            })}
          </div>
        </section>
      </div>
    </div>
  )
}
