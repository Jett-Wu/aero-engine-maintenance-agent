import { useEffect } from 'react'
import { Button } from './Button'

interface ConfirmDialogProps {
  open: boolean
  title: string
  description?: string
  error?: string
  confirmText?: string
  cancelText?: string
  pending?: boolean
  tone?: 'danger' | 'primary'
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  open,
  title,
  description,
  error,
  confirmText = '删除',
  cancelText = '取消',
  pending = false,
  tone = 'danger',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pending) onCancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel, open, pending])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4"
      onMouseDown={() => {
        if (!pending) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        className="w-[360px] max-w-full rounded-[14px] border border-border bg-background p-5 shadow-md"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id="confirm-dialog-title" className="text-[15px] font-semibold text-foreground">
          {title}
        </h2>
        {description ? (
          <p className="mt-2 break-all text-[13px] leading-[1.55] text-muted">{description}</p>
        ) : null}
        {error ? (
          <p className="mt-2 break-all text-[12px] leading-[1.55] text-danger">{error}</p>
        ) : null}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onCancel} disabled={pending}>
            {cancelText}
          </Button>
          <Button
            size="sm"
            onClick={onConfirm}
            disabled={pending}
            className={
              tone === 'danger'
                ? 'border border-danger/30 bg-danger/10 text-danger hover:bg-danger/15'
                : undefined
            }
          >
            {pending ? '处理中…' : confirmText}
          </Button>
        </div>
      </div>
    </div>
  )
}
