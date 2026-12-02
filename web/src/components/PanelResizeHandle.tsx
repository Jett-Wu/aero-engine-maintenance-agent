import type { PointerEvent as ReactPointerEvent } from 'react'
import { cn } from '../lib/cn'

interface PanelResizeHandleProps {
  side: 'left' | 'right'
  label: string
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  onReset?: () => void
}

export function PanelResizeHandle({
  side,
  label,
  onPointerDown,
  onReset,
}: PanelResizeHandleProps) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className={cn(
        'group absolute inset-y-0 z-20 w-1.5 cursor-col-resize touch-none select-none transition-colors',
        'hover:bg-primary/[0.04] active:bg-primary/[0.07]',
        side === 'left' ? 'left-0' : 'right-0',
      )}
    >
      <span
        className={cn(
          'pointer-events-none absolute inset-y-0 w-px bg-transparent transition-colors group-hover:bg-primary/40 group-active:bg-primary/60',
          side === 'left' ? 'left-0' : 'right-0',
        )}
      />
    </div>
  )
}
