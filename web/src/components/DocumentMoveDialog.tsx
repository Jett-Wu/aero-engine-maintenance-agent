import { useEffect, useState } from 'react'
import { Folder, Inbox, X } from 'lucide-react'
import {
  fetchFolders,
  moveDocument,
  type LibraryDocument,
  type LibraryFolder,
} from '../features/library/api'

interface DocumentMoveDialogProps {
  documents: LibraryDocument[] | null
  onClose: () => void
  onMoved: () => void
}

export function DocumentMoveDialog({ documents, onClose, onMoved }: DocumentMoveDialogProps) {
  const [folders, setFolders] = useState<LibraryFolder[]>([])
  const [loading, setLoading] = useState(false)
  const [movingId, setMovingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const multiple = (documents?.length ?? 0) > 1

  useEffect(() => {
    if (!documents?.length) return
    let cancelled = false
    setLoading(true)
    setError(null)
    fetchFolders()
      .then((list) => {
        if (cancelled) return
        setFolders(
          multiple ? list : list.filter((folder) => folder.id !== documents[0].folder_id),
        )
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '文件夹加载失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [documents, multiple])

  useEffect(() => {
    if (!documents?.length) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !movingId) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [documents, movingId, onClose])

  if (!documents?.length) return null

  const moveTo = async (folderId: string) => {
    setMovingId(folderId)
    setError(null)
    try {
      for (const document of documents) {
        await moveDocument(document.code, folderId)
      }
      onMoved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '移动失败')
    } finally {
      setMovingId(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4"
      onMouseDown={() => {
        if (!movingId) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="move-document-title"
        className="w-[360px] max-w-full overflow-hidden rounded-[14px] border border-border bg-background shadow-md"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex h-11 items-center justify-between border-b border-border px-4">
          <h2 id="move-document-title" className="text-[13px] font-medium text-foreground">
            移动到文件夹
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            disabled={Boolean(movingId)}
            className="grid size-6 shrink-0 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
          >
            <X size={14} strokeWidth={2} />
          </button>
        </div>

        {error ? (
          <div className="border-b border-danger/20 bg-danger/8 px-4 py-2 text-[12px] text-danger">
            {error}
          </div>
        ) : null}

        <div className="max-h-[320px] overflow-y-auto p-2">
          {loading ? (
            <p className="px-2 py-3 text-[12px] text-muted">加载中…</p>
          ) : folders.length ? (
            folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => void moveTo(folder.id)}
                disabled={Boolean(movingId)}
                className="flex h-9 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
              >
                {folder.is_system ? (
                  <Inbox size={15} strokeWidth={1.7} className="shrink-0" />
                ) : (
                  <Folder size={15} strokeWidth={1.7} className="shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                {movingId === folder.id ? (
                  <span className="text-[12px] text-muted">移动中…</span>
                ) : null}
              </button>
            ))
          ) : (
            <p className="px-2 py-3 text-[12px] text-muted">没有其他可移动到的文件夹</p>
          )}
        </div>
      </div>
    </div>
  )
}
