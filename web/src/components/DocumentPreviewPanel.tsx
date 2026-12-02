import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Download, FileText, Maximize2, Minimize2 } from 'lucide-react'
import {
  documentFileUrl,
  fetchPreview,
  type DocumentPreview,
  type LibraryDocument,
} from '../features/library/api'
import { cn } from '../lib/cn'

const previewCache = new Map<string, DocumentPreview>()

function suffixOf(fileName: string): string {
  return fileName.split('.').pop()?.toLowerCase() ?? ''
}

export function DocumentPreviewPanel({
  document,
  initialPage = null,
}: {
  document: LibraryDocument | null
  initialPage?: number | null
}) {
  const [preview, setPreview] = useState<DocumentPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    setExpanded(false)
  }, [document?.code])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (expanded) {
      if (dialog.open) dialog.close()
      dialog.showModal()
    } else {
      if (dialog.open) dialog.close()
      dialog.show()
    }
  }, [expanded])

  useEffect(() => {
    if (!expanded) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    const previousOverflow = window.document.body.style.overflow
    window.document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [expanded])

  const handleDialogClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    if (!expanded) return
    const dialog = event.currentTarget
    const rect = dialog.getBoundingClientRect()
    const outside =
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    if (outside) setExpanded(false)
  }

  useEffect(() => {
    if (!document) {
      setPreview(null)
      setLoading(false)
      setError(null)
      return
    }
    if (suffixOf(document.file_name) === 'pdf') {
      setPreview({ kind: 'pdf' })
      setLoading(false)
      setError(null)
      return
    }

    const cacheKey = `${document.code}:${document.size_bytes}:${document.created_at}`
    const cached = previewCache.get(cacheKey)
    if (cached) {
      setPreview(cached)
      setLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    setPreview(null)
    setLoading(true)
    setError(null)
    fetchPreview(document.code)
      .then((result) => {
        previewCache.set(cacheKey, result)
        if (!cancelled) setPreview(result)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '预览加载失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [document])

  if (!document) return null

  const downloadUrl = documentFileUrl(document.code, true)
  const pdfUrl = `${documentFileUrl(document.code)}?v=${document.size_bytes}-${encodeURIComponent(
    document.created_at,
  )}${initialPage ? `#page=${initialPage}` : ''}`

  return (
    <dialog
      ref={dialogRef}
      aria-label="原文预览"
      onCancel={(event) => {
        event.preventDefault()
        setExpanded(false)
      }}
      onClick={handleDialogClick}
      className={cn(
        'preview-dialog flex min-h-0 flex-col bg-surface',
        expanded ? 'preview-dialog-expanded' : 'flex-1',
      )}
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
          <FileText size={14} strokeWidth={1.7} className="shrink-0 text-muted" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground-secondary" title={document.file_name}>
            {document.file_name}
          </span>
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            aria-label={expanded ? '还原预览大小' : '放大预览'}
            title={expanded ? '还原预览大小' : '放大预览'}
            className="grid size-7 shrink-0 place-items-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground"
          >
            {expanded ? (
              <Minimize2 size={14} strokeWidth={1.8} />
            ) : (
              <Maximize2 size={14} strokeWidth={1.8} />
            )}
          </button>
          <a
            href={downloadUrl}
            download
            aria-label="下载原文件"
            title="下载原文件"
            className="grid size-7 shrink-0 place-items-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground"
          >
            <Download size={14} strokeWidth={1.8} />
          </a>
        </div>

      {loading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-[12px] text-muted">
          加载预览…
        </div>
      ) : error ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-[13px] text-foreground">预览加载失败</p>
          <p className="text-[12px] text-muted">{error}</p>
          <a href={downloadUrl} download className="text-[12px] text-primary hover:underline">
            下载原文件
          </a>
        </div>
      ) : preview?.kind === 'pdf' ? (
        <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
          <iframe
            src={pdfUrl}
            title={`预览 ${document.file_name}`}
            className="absolute inset-x-0 top-[-48px] h-[calc(100%+48px)] w-full border-0 bg-background"
          />
        </div>
      ) : preview?.kind === 'docx' ? (
        <div className="preview-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {preview.paragraphs.map((paragraph, index) => (
            <p
              key={`${index}-${paragraph.slice(0, 12)}`}
              className="mb-2 text-[13px] leading-[1.75] text-foreground"
            >
              {paragraph}
            </p>
          ))}
        </div>
      ) : preview?.kind === 'xlsx' ? (
        <div className="preview-scroll min-h-0 flex-1 overflow-auto">
          <table className="min-w-full border-collapse text-[12px]">
            <tbody>
              {preview.sheets[0]?.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => (
                    <td
                      key={cellIndex}
                      className={cn(
                        'whitespace-nowrap border-b border-r border-border/60 px-2 py-1 align-top text-foreground',
                        rowIndex === 0 && 'sticky top-0 z-10 bg-surface-hover font-medium',
                      )}
                    >
                      {cell || '\u00a0'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FileText size={20} strokeWidth={1.6} className="text-muted" />
          <p className="text-[13px] text-foreground">暂不支持内嵌预览</p>
          <p className="text-[12px] leading-[1.6] text-muted">
            {preview?.kind === 'unsupported' ? preview.reason : '请下载后打开'}
          </p>
          <a href={downloadUrl} download className="text-[12px] text-primary hover:underline">
            下载原文件
          </a>
        </div>
      )}
    </dialog>
  )
}
