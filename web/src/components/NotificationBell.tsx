import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Bell, CheckCircle2, LoaderCircle } from 'lucide-react'
import {
  fetchDocuments,
  type LibraryDocument,
} from '../features/library/api'

interface BuildNotice {
  id: string
  title: string
  message: string
  tone: 'success' | 'error'
  at: number
}

function noticeMessage(document: LibraryDocument): string {
  if (document.status === 'error') {
    return document.error || '解析失败'
  }
  return `${document.atomic_count} 事实 · ${document.entity_count} 实体 · ${document.relation_count} 关系`
}

export function NotificationBell() {
  const [documents, setDocuments] = useState<LibraryDocument[]>([])
  const [notices, setNotices] = useState<BuildNotice[]>([])
  const [unread, setUnread] = useState(0)
  const [open, setOpen] = useState(false)
  const previousStatus = useRef<Map<string, string> | null>(null)
  const noticeSeq = useRef(0)

  useEffect(() => {
    let cancelled = false
    let timer = 0

    const load = async () => {
      try {
        const list = await fetchDocuments('all')
        if (cancelled) return
        setDocuments(list)
        const current = new Map(list.map((document) => [document.code, document.status]))
        const previous = previousStatus.current
        if (previous) {
          const fresh: BuildNotice[] = []
          for (const document of list) {
            const before = previous.get(document.code)
            if (before === 'parsing' && (document.status === 'ready' || document.status === 'error')) {
              noticeSeq.current += 1
              fresh.push({
                id: `${document.code}-${noticeSeq.current}`,
                title: document.file_name,
                message: noticeMessage(document),
                tone: document.status === 'ready' ? 'success' : 'error',
                at: Date.now(),
              })
            }
          }
          if (fresh.length) {
            setNotices((existing) => [...fresh, ...existing].slice(0, 20))
            setUnread((count) => count + fresh.length)
          }
        }
        previousStatus.current = current
        const parsing = list.some((document) => document.status === 'parsing')
        window.clearTimeout(timer)
        timer = window.setTimeout(load, parsing ? 1800 : 8000)
      } catch {
        window.clearTimeout(timer)
        timer = window.setTimeout(load, 8000)
      }
    }

    void load()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (open) setUnread(0)
  }, [open])

  const ready = documents.filter((document) => document.status === 'ready').length
  const errors = documents.filter((document) => document.status === 'error').length
  const parsing = documents.filter((document) => document.status === 'parsing').length
  const pending = documents.filter((document) => document.status === 'pending').length
  const total = documents.length
  const finished = ready + errors
  const percent = total ? Math.round((finished / total) * 100) : 0

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        title="建图动态"
        aria-label={`建图动态${unread ? `，${unread} 条新消息` : ''}`}
        aria-expanded={open}
        className="relative grid size-10 place-items-center rounded-full text-foreground-secondary transition-colors duration-150 ease-apple hover:bg-surface-hover hover:text-primary"
      >
        <Bell size={21} strokeWidth={1.7} />
        {unread > 0 ? (
          <span className="absolute right-0.5 top-0.5 grid min-w-[17px] place-items-center rounded-full bg-danger px-1 text-[9px] font-semibold leading-[17px] text-white">
            {unread > 9 ? '9+' : unread}
          </span>
        ) : parsing > 0 ? (
          <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-primary" />
        ) : null}
      </button>

      {open ? (
        <>
          <div
            className="fixed inset-0 z-40"
            onMouseDown={() => setOpen(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-label="建图动态"
            className="absolute right-0 top-full z-50 mt-2 w-[318px] overflow-hidden rounded-[12px] border border-border bg-background shadow-lg"
          >
            <div className="border-b border-border px-4 py-3">
              <div className="flex items-center justify-between">
                <p className="text-[13px] font-semibold text-foreground">建图动态</p>
                <span className="text-[11px] tabular-nums text-muted">
                  {finished}/{total}
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-hover">
                <span
                  className="block h-full rounded-full bg-primary transition-[width] duration-300"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <p className="mt-1.5 text-[11px] text-muted">
                已建图 {ready}
                {parsing ? ` · 解析中 ${parsing}` : ''}
                {pending ? ` · 待建图 ${pending}` : ''}
                {errors ? ` · 失败 ${errors}` : ''}
              </p>
            </div>

            <div className="max-h-[300px] overflow-y-auto p-1.5">
              {notices.length ? (
                notices.map((notice) => (
                  <div
                    key={notice.id}
                    className="flex items-start gap-2 rounded-[7px] px-2.5 py-2 hover:bg-surface-hover"
                  >
                    {notice.tone === 'success' ? (
                      <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-success" />
                    ) : (
                      <AlertCircle size={14} className="mt-0.5 shrink-0 text-danger" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12px] text-foreground">{notice.title}</p>
                      <p className="mt-0.5 break-words text-[11px] leading-[1.45] text-muted">
                        {notice.tone === 'success' ? '建图完成 · ' : '建图失败 · '}
                        {notice.message}
                      </p>
                    </div>
                    <span className="shrink-0 text-[10px] tabular-nums text-muted">
                      {new Date(notice.at).toLocaleTimeString('zh-CN', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                ))
              ) : (
                <p className="px-3 py-7 text-center text-[11px] text-muted">
                  建图完成后会在这里提醒
                </p>
              )}
            </div>

            {parsing > 0 ? (
              <div className="flex items-center gap-1.5 border-t border-border px-4 py-2 text-[11px] text-muted">
                <LoaderCircle size={12} className="animate-spin text-primary" />
                正在建图，完成后自动提醒
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
