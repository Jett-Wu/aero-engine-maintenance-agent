import { cn } from '../lib/cn'
import type { AskMode } from '../store/appStore'

const ITEMS: { id: AskMode; label: string }[] = [
  { id: 'ask', label: '知识问答' },
  { id: 'risk', label: '风险研判' },
]

interface ModeSwitchProps {
  value: AskMode
  onChange: (mode: AskMode) => void
}

export function ModeSwitch({ value, onChange }: ModeSwitchProps) {
  const index = Math.max(0, ITEMS.findIndex((item) => item.id === value))

  return (
    <div
      role="tablist"
      aria-label="问答模式"
      className="relative inline-flex items-center rounded-full border border-border bg-transparent p-0.5"
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%-0.25rem)] rounded-full bg-primary-soft transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
        style={{ transform: `translateX(${index * 100}%)` }}
      />
      {ITEMS.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          onClick={() => onChange(item.id)}
          className={cn(
            'relative z-10 h-7 min-w-[82px] rounded-full px-3.5 text-[14px] font-medium',
            'transition-colors duration-200 ease-apple',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
            value === item.id
              ? 'font-semibold text-primary'
              : 'text-muted/70 hover:text-foreground',
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}
