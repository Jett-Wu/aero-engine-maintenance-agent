import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'

export function PanelHeader({
  title,
  hint,
  actions,
}: {
  title: string
  hint?: string
  actions?: ReactNode
}) {
  return (
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
      <div className="flex min-w-0 items-baseline gap-2">
        <h2 className="truncate text-[14px] font-medium text-foreground">{title}</h2>
        {hint ? <span className="shrink-0 text-[12px] text-muted">{hint}</span> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
    </div>
  )
}

export function PanelEmpty({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon
  title: string
  description?: string
  children?: ReactNode
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <span className="grid size-9 place-items-center rounded-[10px] border border-border bg-background text-muted">
        <Icon size={18} strokeWidth={1.7} />
      </span>
      <p className="text-[14px] font-medium text-foreground">{title}</p>
      {description ? (
        <p className="max-w-[260px] text-[13px] leading-[1.6] text-muted">{description}</p>
      ) : null}
      {children}
    </div>
  )
}
