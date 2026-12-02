import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  BookOpen,
  Keyboard,
  MessageSquare,
  ScanLine,
  ShieldAlert,
  UploadCloud,
} from 'lucide-react'
import { PageHeader } from '../components/PageHeader'
import { PROMPT_EXAMPLES } from '../features/knowledge/examples'
import { formatCount } from '../features/knowledge/api'
import {
  fetchAnalysisSummary,
  type AnalysisSummary,
} from '../features/library/api'
import { usePageTitle } from '../hooks/usePageTitle'
import { useAppStore } from '../store/appStore'
import { cn } from '../lib/cn'

const SHORTCUTS = [
  { keys: 'Enter', action: '发送问题' },
  { keys: 'Shift + Enter', action: '换行' },
  { keys: 'Ctrl / ⌘ + K', action: '聚焦输入框' },
]

export function HelpPage() {
  usePageTitle('使用指南')
  const navigate = useNavigate()
  const queuePrompt = useAppStore((state) => state.queuePrompt)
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
  const processing = (summary?.parsing ?? 0) + (summary?.pending ?? 0)
  const hasReady = ready > 0
  const statusText = !summary
    ? '正在读取知识库状态…'
    : documents === 0
      ? '尚未上传资料，请先完成资料入库。'
      : processing > 0
        ? `还有 ${formatCount(processing)} 份资料在解析。`
        : `已有 ${formatCount(ready)} 份资料可用。`
  const statusAction = !summary
    ? null
    : documents === 0 || processing > 0
      ? { label: '查看文档库', to: '/library' }
      : { label: '开始提问', to: '/ask' }

  const steps = [
    {
      number: '01',
      title: '上传资料',
      icon: UploadCloud,
      description: '支持 PDF、Word、Excel，可批量上传。',
      to: '/library',
      action: documents > 0 ? '继续上传' : '去上传资料',
    },
    {
      number: '02',
      title: '解析并建立图谱',
      icon: ScanLine,
      description: '解析资料并自动抽取知识、实体与关系。',
      to: '/library',
      action: '查看解析进度',
    },
    {
      number: '03',
      title: '问答与风险研判',
      icon: MessageSquare,
      description: '知识问答查依据；风险研判描述事件。',
      to: hasReady ? '/ask' : '/library',
      action: hasReady ? '开始提问' : '查看解析',
    },
  ]

  const askExamples = PROMPT_EXAMPLES.filter((example) => example.mode === 'ask')
  const riskExamples = PROMPT_EXAMPLES.filter((example) => example.mode === 'risk')

  const useExample = (text: string, mode: 'ask' | 'risk') => {
    queuePrompt(text, mode)
    navigate('/ask')
  }

  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto">
      <div className="relative mx-auto w-full max-w-[1120px] px-6 py-8 lg:px-10">
        <PageHeader
          title="使用指南"
          description="从资料入库到可核验回答，按三个步骤完成配置与提问。"
        />

        <section className="mt-6 flex flex-col gap-3 rounded-[14px] border border-border bg-surface px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-primary-soft text-primary">
              <BookOpen size={18} strokeWidth={1.7} />
            </span>
            <div>
              <p className="text-[14px] font-medium text-foreground">知识库状态</p>
              <p className="mt-0.5 text-[14px] text-muted">{statusText}</p>
            </div>
          </div>
          {statusAction ? (
            <Link
              to={statusAction.to}
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 self-start rounded-field border border-border-strong bg-background px-3 text-[14px] font-medium text-foreground-secondary transition-colors hover:bg-surface-hover hover:text-foreground sm:self-auto"
            >
              {statusAction.label}
              <ArrowRight size={14} />
            </Link>
          ) : null}
        </section>

        <section className="mt-10" aria-labelledby="guide-steps">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <h2 id="guide-steps" className="text-[20px] font-semibold text-foreground">
              操作流程
            </h2>
            <span className="text-[14px] text-muted">资料入库 → 解析建图 → 问答研判</span>
          </div>
          <div className="mt-3 space-y-2.5">
            {steps.map((step) => {
              const Icon = step.icon
              return (
                <article
                  key={step.number}
                  className="grid gap-3 rounded-[12px] border border-border bg-background p-3.5 transition-colors hover:border-border-strong sm:grid-cols-[32px_minmax(0,1fr)_auto] sm:items-center sm:p-4"
                >
                  <span className="grid size-7 place-items-center rounded-full bg-primary-soft text-[12px] font-semibold tabular-nums text-primary">
                    {step.number}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Icon size={16} strokeWidth={1.7} className="text-primary" />
                      <h3 className="text-[16px] font-medium text-foreground">{step.title}</h3>
                    </div>
                    <p className="mt-1 text-[13px] leading-[1.5] text-foreground-secondary">
                      {step.description}
                    </p>
                  </div>
                  <Link
                    to={step.to}
                    className="inline-flex h-8 w-fit shrink-0 items-center justify-center gap-1 self-start rounded-field border border-border px-2.5 text-[13px] font-medium text-foreground-secondary transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground sm:self-center"
                  >
                    {step.action}
                    <ArrowRight size={13} />
                  </Link>
                </article>
              )
            })}
          </div>
        </section>

        <section className="mt-10" aria-labelledby="how-to-ask">
          <div>
            <h2 id="how-to-ask" className="text-[20px] font-semibold text-foreground">
              怎么问
            </h2>
            <p className="mt-1.5 text-[14px] text-muted">点击示例直接填入问题。</p>
          </div>

          <div className="mt-5 grid gap-5 md:grid-cols-2">
            <div className="rounded-[14px] border border-border bg-background p-5">
              <div className="flex items-center gap-2.5 border-b border-border pb-4">
                <span className="grid size-8 place-items-center rounded-[9px] bg-primary-soft text-primary">
                  <MessageSquare size={17} strokeWidth={1.8} />
                </span>
                <div>
                  <h3 className="text-[15px] font-medium text-foreground">知识问答</h3>
                  <p className="text-[13px] text-muted">查手册依据、限值、任务号和程序</p>
                </div>
              </div>
              <div className="mt-1 divide-y divide-border">
                {askExamples.map((example) => (
                  <button
                    key={example.label}
                    type="button"
                    onClick={() => useExample(example.text, example.mode)}
                    title={example.text}
                    className="group flex w-full items-center gap-3 py-3.5 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-[14px] font-medium text-foreground">
                        {example.label}
                      </span>
                      <span className="mt-1 block line-clamp-1 text-[13px] leading-[1.55] text-muted">
                        {example.description}
                      </span>
                    </span>
                    <span className="grid size-8 shrink-0 place-items-center rounded-full border border-border text-muted transition-colors group-hover:border-primary/30 group-hover:text-primary">
                      <ArrowRight size={14} />
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="rounded-[14px] border border-border bg-background p-5">
              <div className="flex items-center gap-2.5 border-b border-border pb-4">
                <span className="grid size-8 place-items-center rounded-[9px] bg-warning/10 text-warning">
                  <ShieldAlert size={17} strokeWidth={1.8} />
                </span>
                <div>
                  <h3 className="text-[15px] font-medium text-foreground">风险研判</h3>
                  <p className="text-[13px] text-muted">描述事件，判断风险、原因与处置</p>
                </div>
              </div>
              <div className="mt-1 divide-y divide-border">
                {riskExamples.map((example) => (
                  <button
                    key={example.label}
                    type="button"
                    onClick={() => useExample(example.text, example.mode)}
                    title={example.text}
                    className="group flex w-full items-center gap-3 py-3.5 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-[14px] font-medium text-foreground">
                        {example.label}
                      </span>
                      <span className="mt-1 block line-clamp-1 text-[13px] leading-[1.55] text-muted">
                        {example.description}
                      </span>
                    </span>
                    <span className="grid size-8 shrink-0 place-items-center rounded-full border border-border text-muted transition-colors group-hover:border-primary/30 group-hover:text-primary">
                      <ArrowRight size={14} />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="mt-5 flex items-start gap-2.5 rounded-[12px] border border-border bg-surface px-4 py-3.5">
            <BookOpen size={16} className="mt-0.5 shrink-0 text-muted" />
            <p className="text-[14px] leading-[1.6] text-muted">
              写明型号、部件、现象和数值；可继续追问术语或更正条件。点击 E1、E2 查看本轮原文。
            </p>
          </div>
        </section>

        <section className="mt-10" aria-labelledby="help-shortcuts">
          <div className="flex items-center gap-2">
            <Keyboard size={17} className="text-muted" />
            <h2 id="help-shortcuts" className="text-[20px] font-semibold text-foreground">
              键盘操作
            </h2>
          </div>
          <dl className="mt-3 overflow-hidden rounded-[12px] border border-border">
            {SHORTCUTS.map((item, index) => (
              <div
                key={item.keys}
                className={cn(
                  'flex items-center justify-between gap-4 bg-background px-4 py-3',
                  index < SHORTCUTS.length - 1 && 'border-b border-border',
                )}
              >
                <dt className="text-[14px] text-foreground-secondary">{item.action}</dt>
                <dd>
                  <kbd className="rounded-[6px] border border-border bg-surface px-2.5 py-1 text-[13px] font-medium text-foreground-secondary">
                    {item.keys}
                  </kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </div>
  )
}
