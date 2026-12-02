import { cn } from '../lib/cn'

type State = 'idle' | 'loading' | 'ready' | 'error'

export function StatusDot({ state }: { state: State }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        state === 'ready' && 'bg-success',
        state === 'loading' && 'animate-pulse bg-primary',
        state === 'error' && 'bg-danger',
        state === 'idle' && 'bg-muted',
      )}
    />
  )
}
