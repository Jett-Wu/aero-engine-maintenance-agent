import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronsUpDown,
  FileText,
  LoaderCircle,
  Minus,
  RefreshCw,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react'
import { Button } from '../components/Button'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { DocumentAnalysisPanel, AnalysisOverview } from '../components/DocumentAnalysisPanel'
import { DocumentMoveDialog } from '../components/DocumentMoveDialog'
import { DocumentPreviewPanel } from '../components/DocumentPreviewPanel'
import { FolderPanel } from '../components/FolderPanel'
import { PanelEmpty, PanelHeader } from '../components/Panel'
import { PanelResizeHandle } from '../components/PanelResizeHandle'
import { StatusDot } from '../components/StatusDot'
import {
  ApiRequestError,
  deleteAnalysisBatch,
  deleteDocumentAnalysis,
  deleteDocument,
  fetchDocuments,
  startDocumentParse,
  startParseBatch,
  uploadDocument,
  type LibraryDocument,
  type LibraryFolder,
} from '../features/library/api'
import { useAppStore } from '../store/appStore'
import { usePageTitle } from '../hooks/usePageTitle'
import { cn } from '../lib/cn'

const ALL_FOLDER: LibraryFolder = {
  id: 'all',
  name: '全部资料',
  parent_id: null,
  is_system: true,
  document_count: 0,
}

const UNCATEGORIZED: LibraryFolder = {
  id: 'uncategorized',
  name: '未分类',
  parent_id: null,
  is_system: true,
  document_count: 0,
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待解析',
  parsing: '解析中',
  ready: '已建图',
  error: '失败',
}

const STATUS_DOT: Record<string, 'idle' | 'loading' | 'ready' | 'error'> = {
  pending: 'idle',
  parsing: 'loading',
  ready: 'ready',
  error: 'error',
}

const FORMAT_LABEL: Record<string, string> = {
  pdf: 'PDF',
  doc: 'Word',
  docx: 'Word',
  xls: 'Excel',
  xlsx: 'Excel',
}

const FORMAT_TONE: Record<string, string> = {
  PDF: 'border-danger/25 bg-danger/8 text-danger',
  Word: 'border-primary/25 bg-primary/8 text-primary',
  Excel: 'border-success/25 bg-success/8 text-success',
}

const STATUS_ORDER: Record<string, number> = {
  pending: 0,
  parsing: 1,
  ready: 2,
  error: 3,
}

type SortKey = 'name' | 'format' | 'pages' | 'size' | 'status' | 'time'
type SortDir = 'asc' | 'desc'

const SORT_KEYS: readonly SortKey[] = ['name', 'format', 'pages', 'size', 'status', 'time']
const SORT_STORAGE_KEY = 'aero-engine-maintenance-agent-library-sort'
const DEFAULT_SORT: { key: SortKey; dir: SortDir } = { key: 'name', dir: 'asc' }

function loadSort(): { key: SortKey; dir: SortDir } {
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY)
    if (!raw) return DEFAULT_SORT
    const parsed = JSON.parse(raw) as { key?: string; dir?: string }
    if (
      parsed &&
      SORT_KEYS.includes(parsed.key as SortKey) &&
      (parsed.dir === 'asc' || parsed.dir === 'desc')
    ) {
      return { key: parsed.key as SortKey, dir: parsed.dir }
    }
  } catch {
    /* 忽略损坏的本地配置 */
  }
  return DEFAULT_SORT
}

const DOC_GRID =
  'grid-cols-[24px_minmax(0,1fr)_44px_36px_66px_88px_96px] gap-x-2'

const LEFT_MIN = 160
const LEFT_MAX = 520
const RIGHT_MIN = 220
const RIGHT_MAX = 640
const CENTER_MIN = 400
const DEFAULT_LEFT_WIDTH = 210
const DEFAULT_RIGHT_WIDTH = 328

function clampWidth(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function formatOf(fileName: string): string {
  const suffix = fileName.split('.').pop()?.toLowerCase() ?? ''
  return FORMAT_LABEL[suffix] ?? (suffix ? suffix.toUpperCase() : '—')
}

function formatBytes(bytes: number): string {
  if (!bytes) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDate(value: string): string {
  return value ? value.slice(5, 16) : '—'
}

export function LibraryPage() {
  usePageTitle('文档库')
  const [selectedFolder, setSelectedFolder] = useState<LibraryFolder>(ALL_FOLDER)
  const [documents, setDocuments] = useState<LibraryDocument[]>([])
  const [folderRefreshKey, setFolderRefreshKey] = useState(0)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [moveDocuments, setMoveDocuments] = useState<LibraryDocument[] | null>(null)
  const [selectedCodes, setSelectedCodes] = useState<Set<string>>(new Set())
  const [activeDocument, setActiveDocument] = useState<LibraryDocument | null>(null)
  const [rightTab, setRightTab] = useState<'analysis' | 'preview'>('analysis')
  const [previewPage, setPreviewPage] = useState<number | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const deepLinkRef = useRef<string | null>(null)
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [parseTarget, setParseTarget] = useState<LibraryDocument | null>(null)
  const [parsePending, setParsePending] = useState(false)
  const [parseError, setParseError] = useState<string | null>(null)
  const [analysisMenu, setAnalysisMenu] = useState<{
    document: LibraryDocument
    x: number
    y: number
  } | null>(null)
  const [deleteAnalysisTarget, setDeleteAnalysisTarget] = useState<LibraryDocument | null>(null)
  const [deleteAnalysisPending, setDeleteAnalysisPending] = useState(false)
  const [deleteAnalysisError, setDeleteAnalysisError] = useState<string | null>(null)
  const [bulkDeleteAnalysisOpen, setBulkDeleteAnalysisOpen] = useState(false)
  const [bulkDeleteAnalysisPending, setBulkDeleteAnalysisPending] = useState(false)
  const [bulkDeleteAnalysisError, setBulkDeleteAnalysisError] = useState<string | null>(null)
  const [batchTarget, setBatchTarget] = useState<{
    codes: string[]
    total: number
    scope: 'folder' | 'selection'
  } | null>(null)
  const [batchPending, setBatchPending] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [activeBatch, setActiveBatch] = useState<{ codes: string[]; total: number } | null>(null)
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH)
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH)
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>(() => loadSort())
  const [dragOver, setDragOver] = useState(false)
  const [replaceFileName, setReplaceFileName] = useState<string | null>(null)
  const replaceResolver = useRef<((replace: boolean) => void) | null>(null)
  const initialDefaultResolved = useRef(false)
  const parseWasRunning = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    try {
      localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(sort))
    } catch {
      /* 忽略无痕模式等写入失败 */
    }
  }, [sort])

  const loadDocuments = useCallback(async () => {
    try {
      const list = await fetchDocuments(selectedFolder.id)
      setDocuments(list)
      if (!initialDefaultResolved.current) {
        initialDefaultResolved.current = true
        // 首次进入：有资料默认「全部资料」，一份都没有时才回「未分类」。
        if (!list.length) setSelectedFolder(UNCATEGORIZED)
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : '资料列表加载失败')
    }
  }, [selectedFolder.id])

  useEffect(() => {
    void loadDocuments()
  }, [loadDocuments])

  // 图谱来源证据深链：?doc=<code>&page=<n>&tab=preview|analysis
  useEffect(() => {
    const docCode = searchParams.get('doc')
    if (!docCode) {
      deepLinkRef.current = null
      return
    }
    if (!documents.length) return
    const token = `${docCode}:${searchParams.get('page') ?? ''}:${searchParams.get('tab') ?? ''}`
    if (deepLinkRef.current === token) return
    const target = documents.find((document) => document.code === docCode)
    if (!target) {
      if (selectedFolder.id !== ALL_FOLDER.id) setSelectedFolder(ALL_FOLDER)
      return
    }
    deepLinkRef.current = token
    const page = Number(searchParams.get('page'))
    setSelectedCodes(new Set([target.code]))
    setActiveDocument(target)
    setRightTab(searchParams.get('tab') === 'preview' ? 'preview' : 'analysis')
    setPreviewPage(Number.isFinite(page) && page > 0 ? page : null)
    setSearchParams({}, { replace: true })
  }, [documents, searchParams, selectedFolder.id, setSearchParams])

  useEffect(() => {
    if (!documents.some((document) => document.status === 'parsing')) {
      if (parseWasRunning.current) {
        parseWasRunning.current = false
        void useAppStore.getState().fetchHealth()
      }
      return
    }
    parseWasRunning.current = true
    const timer = window.setInterval(() => {
      void loadDocuments()
    }, 800)
    return () => window.clearInterval(timer)
  }, [documents, loadDocuments])

  useEffect(() => {
    setSelectedCodes(new Set())
  }, [selectedFolder.id])

  useEffect(() => {
    setSelectedCodes((current) => {
      if (!current.size) return current
      const available = new Set(documents.map((document) => document.code))
      const next = new Set([...current].filter((code) => available.has(code)))
      return next.size === current.size ? current : next
    })
  }, [documents])

  useEffect(() => {
    if (!activeDocument) return
    if (!selectedCodes.has(activeDocument.code)) {
      setActiveDocument(null)
      return
    }
    const current = documents.find((document) => document.code === activeDocument.code)
    if (!current) setActiveDocument(null)
    else if (current !== activeDocument) setActiveDocument(current)
  }, [activeDocument, documents, selectedCodes])

  const askReplace = (fileName: string) =>
    new Promise<boolean>((resolve) => {
      replaceResolver.current = resolve
      setReplaceFileName(fileName)
    })

  const answerReplace = (replace: boolean) => {
    const resolve = replaceResolver.current
    replaceResolver.current = null
    setReplaceFileName(null)
    resolve?.(replace)
  }

  const uploadOne = async (file: File, folderId: string) => {
    try {
      await uploadDocument(file, folderId)
      return true
    } catch (err) {
      const duplicate =
        err instanceof ApiRequestError && err.status === 409 && err.message.includes('同名')
      if (!duplicate) throw err
      const replace = await askReplace(file.name)
      if (!replace) return false
      await uploadDocument(file, folderId, true)
      return true
    }
  }

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files)
    if (!list.length) return
    const folderId = selectedFolder.is_system ? 'uncategorized' : selectedFolder.id
    setUploading(true)
    setUploadError(null)
    try {
      let changed = false
      for (const file of list) {
        const uploaded = await uploadOne(file, folderId)
        changed = changed || uploaded
      }
      if (changed) {
        await loadDocuments()
        setFolderRefreshKey((key) => key + 1)
        await useAppStore.getState().fetchHealth()
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : '上传失败')
      await loadDocuments()
      setFolderRefreshKey((key) => key + 1)
    } finally {
      setUploading(false)
    }
  }

  const openFilePicker = () => fileInputRef.current?.click()

  const selectedDocuments = documents.filter((document) => selectedCodes.has(document.code))
  const allSelected = documents.length > 0 && selectedDocuments.length === documents.length
  const selectedAnalysisDocuments = selectedDocuments.filter(
    (document) => document.status === 'ready' || document.status === 'error',
  )
  const isBatchEligible = (document: LibraryDocument) =>
    document.status === 'pending' || document.status === 'error'
  const batchEligibleDocuments = documents.filter(isBatchEligible)
  const selectedBatchCodes = selectedDocuments.filter(isBatchEligible).map((document) => document.code)
  const batchFinished = activeBatch
    ? activeBatch.codes.filter((code) => {
        const document = documents.find((item) => item.code === code)
        return document?.status === 'ready' || document?.status === 'error'
      }).length
    : 0
  const hasParsingDocument = documents.some((document) => document.status === 'parsing')

  useEffect(() => {
    if (!activeBatch) return
    if (batchFinished >= activeBatch.total && !hasParsingDocument) {
      setActiveBatch(null)
      void loadDocuments()
    }
  }, [activeBatch, batchFinished, hasParsingDocument, loadDocuments])

  const sortedDocuments = [...documents].sort((a, b) => {
    const direction = sort.dir === 'asc' ? 1 : -1
    let result = 0
    if (sort.key === 'name') result = a.file_name.localeCompare(b.file_name, 'zh-CN')
    else if (sort.key === 'format')
      result = formatOf(a.file_name).localeCompare(formatOf(b.file_name), 'zh-CN')
    else if (sort.key === 'pages') result = a.pages - b.pages
    else if (sort.key === 'size') result = a.size_bytes - b.size_bytes
    else if (sort.key === 'status')
      result = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
    else result = a.created_at.localeCompare(b.created_at)
    if (result === 0) result = a.file_name.localeCompare(b.file_name, 'zh-CN')
    return result * direction
  })

  const toggleCode = (code: string) => {
    setSelectedCodes((current) => {
      const next = new Set(current)
      if (next.has(code)) next.delete(code)
      else next.add(code)
      return next
    })
  }

  const selectOnlyDocument = (document: LibraryDocument) => {
    if (selectedCodes.size === 1 && selectedCodes.has(document.code)) {
      setSelectedCodes(new Set())
      setActiveDocument(null)
      return
    }
    setSelectedCodes(new Set([document.code]))
    setActiveDocument(document)
  }

  const focusDocument = (document: LibraryDocument) => {
    setSelectedCodes(new Set([document.code]))
    setActiveDocument(document)
    setPreviewPage(null)
  }

  const toggleDocumentChecked = (document: LibraryDocument) => {
    const wasSelected = selectedCodes.has(document.code)
    toggleCode(document.code)
    if (wasSelected) {
      if (activeDocument?.code === document.code) setActiveDocument(null)
    } else {
      setActiveDocument(document)
      setPreviewPage(null)
    }
  }

  const requestParse = (document: LibraryDocument) => {
    if (document.status === 'parsing') return
    setParseError(null)
    setParseTarget(document)
  }

  const openAnalysisMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    document: LibraryDocument,
  ) => {
    event.stopPropagation()
    focusDocument(document)
    const rect = event.currentTarget.getBoundingClientRect()
    setAnalysisMenu({
      document,
      x: Math.max(8, Math.min(rect.left, window.innerWidth - 164)),
      y: rect.bottom + 6,
    })
  }

  const chooseRebuild = () => {
    if (!analysisMenu) return
    const target = analysisMenu.document
    setAnalysisMenu(null)
    requestParse(target)
  }

  const chooseDeleteAnalysis = () => {
    if (!analysisMenu) return
    const target = analysisMenu.document
    setAnalysisMenu(null)
    setDeleteAnalysisError(null)
    setDeleteAnalysisTarget(target)
  }

  const confirmDeleteAnalysis = async () => {
    if (!deleteAnalysisTarget) return
    setDeleteAnalysisPending(true)
    setDeleteAnalysisError(null)
    try {
      await deleteDocumentAnalysis(deleteAnalysisTarget.code)
      const cleared: LibraryDocument = {
        ...deleteAnalysisTarget,
        status: 'pending',
        progress: 0,
        stage: '',
        atomic_count: 0,
        entity_count: 0,
        relation_count: 0,
        parsed_at: '',
        error: '',
      }
      setDeleteAnalysisTarget(null)
      setRightTab('analysis')
      focusDocument(cleared)
      await loadDocuments()
      void useAppStore.getState().fetchHealth()
    } catch (err) {
      setDeleteAnalysisError(err instanceof Error ? err.message : '删除解析数据失败')
    } finally {
      setDeleteAnalysisPending(false)
    }
  }

  const requestBulkDeleteAnalysis = () => {
    if (!selectedAnalysisDocuments.length) return
    setBulkDeleteAnalysisError(null)
    setBulkDeleteAnalysisOpen(true)
  }

  const confirmBulkDeleteAnalysis = async () => {
    const codes = selectedAnalysisDocuments.map((document) => document.code)
    if (!codes.length) return
    setBulkDeleteAnalysisPending(true)
    setBulkDeleteAnalysisError(null)
    try {
      const result = await deleteAnalysisBatch(codes)
      if (!result.count) {
        throw new Error('没有可删除的解析数据，可能已在解析或尚未建图')
      }
      setBulkDeleteAnalysisOpen(false)
      setSelectedCodes(new Set())
      setActiveDocument(null)
      setRightTab('analysis')
      await loadDocuments()
      void useAppStore.getState().fetchHealth()
    } catch (err) {
      setBulkDeleteAnalysisError(err instanceof Error ? err.message : '批量删除解析数据失败')
    } finally {
      setBulkDeleteAnalysisPending(false)
    }
  }

  const requestBatchParse = (scope: 'folder' | 'selection') => {
    const source =
      scope === 'selection'
        ? sortedDocuments.filter((document) => selectedCodes.has(document.code))
        : sortedDocuments
    const codes = source.filter(isBatchEligible).map((document) => document.code)
    if (!codes.length) return
    setBatchError(null)
    setBatchTarget({ codes, total: codes.length, scope })
  }

  const confirmBatchParse = async () => {
    if (!batchTarget) return
    setBatchPending(true)
    setBatchError(null)
    try {
      const result = await startParseBatch(batchTarget.codes)
      if (!result.started || !result.count) {
        throw new Error('没有可建图的资料，可能已在解析或已完成')
      }
      setActiveBatch({ codes: result.codes, total: result.count })
      setBatchTarget(null)
      setSelectedCodes(new Set())
      setRightTab('analysis')
      await loadDocuments()
      void useAppStore.getState().fetchHealth()
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : '启动一键建图失败')
    } finally {
      setBatchPending(false)
    }
  }

  const confirmParse = async () => {
    if (!parseTarget) return
    setParsePending(true)
    setParseError(null)
    try {
      await startDocumentParse(parseTarget.code)
      const target = parseTarget
      setParseTarget(null)
      setRightTab('analysis')
      focusDocument({
        ...target,
        status: 'parsing',
        progress: 3,
        stage: '准备解析',
        error: '',
      })
      await loadDocuments()
    } catch (err) {
      setParseError(err instanceof Error ? err.message : '启动解析失败')
    } finally {
      setParsePending(false)
    }
  }

  const toggleAll = () => {
    setSelectedCodes(
      allSelected ? new Set() : new Set(documents.map((document) => document.code)),
    )
  }

  const toggleSort = (key: SortKey) => {
    setSort((current) => {
      if (current.key === key) {
        return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
      }
      return { key, dir: ['pages', 'size', 'time'].includes(key) ? 'desc' : 'asc' }
    })
  }

  const sortHeader = (key: SortKey, label: string, align: 'left' | 'center' = 'left') => (
    <button
      type="button"
      onClick={() => toggleSort(key)}
      title={`按${label}排序`}
      aria-label={`按${label}排序`}
      className={cn(
        'flex w-full items-center whitespace-nowrap hover:text-foreground',
        align === 'center' ? 'justify-center text-center' : 'justify-start text-left',
        sort.key === key && 'text-foreground',
      )}
    >
      <span className="relative inline-flex items-center">
        {label}
        <span
          aria-hidden="true"
          className="absolute left-full top-1/2 ml-1 flex -translate-y-1/2 items-center"
        >
          {sort.key === key ? (
            sort.dir === 'asc' ? (
              <ArrowUp size={12} strokeWidth={2} />
            ) : (
              <ArrowDown size={12} strokeWidth={2} />
            )
          ) : (
            <ChevronsUpDown size={12} strokeWidth={1.8} className="opacity-50" />
          )}
        </span>
      </span>
    </button>
  )

  const beginResize =
    (side: 'left' | 'right') => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      const startX = event.clientX
      const startWidth = side === 'left' ? leftWidth : rightWidth
      const containerWidth =
        event.currentTarget.parentElement?.parentElement?.clientWidth ?? window.innerWidth
      let latest = startWidth

      const onMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX
        const otherWidth = side === 'left' ? rightWidth : leftWidth
        const maxForSide = Math.max(
          side === 'left' ? LEFT_MIN : RIGHT_MIN,
          Math.min(
            side === 'left' ? LEFT_MAX : RIGHT_MAX,
            containerWidth - otherWidth - CENTER_MIN,
          ),
        )
        latest =
          side === 'left'
            ? clampWidth(startWidth + delta, LEFT_MIN, maxForSide)
            : clampWidth(startWidth - delta, RIGHT_MIN, maxForSide)
        if (side === 'left') setLeftWidth(latest)
        else setRightWidth(latest)
      }

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', cleanup)
        window.removeEventListener('pointercancel', cleanup)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', cleanup)
      window.addEventListener('pointercancel', cleanup)
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    }

  const refreshAfterMove = () => {
    void (async () => {
      await loadDocuments()
      setSelectedCodes(new Set())
      setFolderRefreshKey((key) => key + 1)
      await useAppStore.getState().fetchHealth()
    })()
  }

  const confirmBulkDelete = async () => {
    if (!selectedDocuments.length) return
    setBulkDeleting(true)
    try {
      for (const document of selectedDocuments) {
        await deleteDocument(document.code)
      }
      setSelectedCodes(new Set())
      setBulkDeleteOpen(false)
      setUploadError(null)
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : '批量删除失败')
    } finally {
      await loadDocuments()
      setFolderRefreshKey((key) => key + 1)
      await useAppStore.getState().fetchHealth()
      setBulkDeleting(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">文档库</h1>
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.doc,.docx,.xls,.xlsx"
        multiple
        className="hidden"
        onChange={(event) => {
          if (event.target.files) void uploadFiles(event.target.files)
          event.target.value = ''
        }}
      />

      <div className="flex min-h-0 flex-1">
        {/* 左栏：文件夹树 */}
        <aside
          style={{ width: leftWidth }}
          className="relative hidden shrink-0 flex-col border-r border-border bg-surface lg:flex"
        >
          <FolderPanel
            selectedId={selectedFolder.id}
            onSelect={setSelectedFolder}
            refreshKey={folderRefreshKey}
          />
          <PanelResizeHandle
            side="right"
            label="调整文件夹栏宽度"
            onPointerDown={beginResize('left')}
            onReset={() => setLeftWidth(DEFAULT_LEFT_WIDTH)}
          />
        </aside>

        {/* 中栏：资料列表 / 上传 */}
        <section className="flex min-w-0 flex-1 flex-col">
          <PanelHeader
            title="资料列表"
            hint={`${selectedFolder.name} · ${documents.length} 份`}
            actions={
              selectedDocuments.length ? (
                <div className="flex items-center gap-1.5">
                  <span className="mr-1 text-[13px] font-medium text-muted">
                    已选 {selectedDocuments.length}
                  </span>
                  {selectedBatchCodes.length ? (
                    <button
                      type="button"
                      onClick={() => requestBatchParse('selection')}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] px-2.5 text-[13px] font-medium text-primary hover:bg-primary/8"
                    >
                      <Sparkles size={14} strokeWidth={1.9} />
                      建图 {selectedBatchCodes.length}
                    </button>
                  ) : null}
                  {selectedAnalysisDocuments.length ? (
                    <button
                      type="button"
                      onClick={requestBulkDeleteAnalysis}
                      title="只删除已建图的解析数据，保留资料文件"
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] px-2.5 text-[13px] font-medium text-danger hover:bg-danger/8"
                    >
                      删除解析 {selectedAnalysisDocuments.length}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setMoveDocuments(selectedDocuments)}
                    className="h-8 rounded-[7px] px-2.5 text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
                  >
                    移动
                  </button>
                  <button
                    type="button"
                    onClick={() => setBulkDeleteOpen(true)}
                    className="h-8 rounded-[7px] px-2.5 text-[13px] text-danger hover:bg-danger/8"
                  >
                    删除
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedCodes(new Set())}
                    className="h-8 rounded-[7px] px-2.5 text-[13px] text-muted hover:bg-surface-hover hover:text-foreground"
                  >
                    取消
                  </button>
                </div>
              ) : documents.length ? (
                <div className="flex items-center gap-2">
                  {activeBatch ? (
                    <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary-soft px-3 text-[12.5px] font-medium text-primary">
                      <LoaderCircle size={13} className="animate-spin" />
                      建图中 {batchFinished}/{activeBatch.total}
                    </span>
                  ) : batchEligibleDocuments.length && !hasParsingDocument ? (
                    <button
                      type="button"
                      onClick={() => requestBatchParse('folder')}
                      title={`对当前文件夹中 ${batchEligibleDocuments.length} 份待建图资料依次建图`}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border-strong bg-background px-3 text-[12.5px] font-medium text-foreground-secondary transition-colors hover:border-primary/35 hover:text-primary"
                    >
                      <Sparkles size={13} strokeWidth={1.9} />
                      一键建图
                      <span className="rounded-full bg-surface-hover px-1.5 text-[10px] tabular-nums text-muted">
                        {batchEligibleDocuments.length}
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={openFilePicker}
                    disabled={uploading}
                    className="inline-flex h-8 items-center gap-2 rounded-full border border-primary/20 bg-primary-soft pl-1.5 pr-3 text-[13px] font-medium text-primary transition-colors hover:border-primary/35 hover:bg-primary/15 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span className="grid size-5 place-items-center rounded-full bg-primary text-primary-foreground shadow-sm">
                      <UploadCloud size={11} strokeWidth={2} />
                    </span>
                    {uploading ? '上传中…' : '上传资料'}
                  </button>
                </div>
              ) : null
            }
          />

          {uploadError ? (
            <div className="shrink-0 border-b border-danger/20 bg-danger/8 px-4 py-2 text-[12px] text-danger">
              {uploadError}
            </div>
          ) : null}

          {documents.length ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div
                className={cn(
                  'sticky top-0 z-10 grid h-9 items-center border-b border-border bg-background px-4 text-[13px] text-muted',
                  DOC_GRID,
                )}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={
                    allSelected ? true : selectedDocuments.length ? 'mixed' : false
                  }
                  aria-label={allSelected ? '取消全选' : '全选当前列表'}
                  onClick={toggleAll}
                  className={cn(
                    'grid size-4 place-items-center justify-self-center rounded-[4px] border transition-colors',
                    allSelected || selectedDocuments.length
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border-strong bg-background text-transparent hover:border-primary/50',
                  )}
                >
                  {allSelected ? (
                    <Check size={11} strokeWidth={2.5} />
                  ) : selectedDocuments.length ? (
                    <Minus size={11} strokeWidth={2.5} />
                  ) : null}
                </button>
                {sortHeader('name', '文件名')}
                {sortHeader('format', '格式', 'center')}
                {sortHeader('pages', '页数', 'center')}
                {sortHeader('size', '大小', 'center')}
                {sortHeader('status', '知识状态', 'center')}
                {sortHeader('time', '上传时间', 'center')}
              </div>
                {sortedDocuments.map((document) => {
                  const checked = selectedCodes.has(document.code)
                  const format = formatOf(document.file_name)
                  return (
                    <div
                      key={document.code}
                      onClick={() => selectOnlyDocument(document)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          selectOnlyDocument(document)
                        }
                      }}
                      tabIndex={0}
                      className={cn(
                        'grid h-11 cursor-pointer select-none items-center border-b border-border/70 px-4 text-[13px] outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover',
                        checked && 'bg-primary-soft/30',
                        DOC_GRID,
                      )}
                    >
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        aria-label={checked ? `取消选择 ${document.file_name}` : `选择 ${document.file_name}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          toggleDocumentChecked(document)
                        }}
                        className={cn(
                          'grid size-4 place-items-center justify-self-center rounded-[4px] border transition-colors',
                          checked
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border-strong bg-background text-transparent hover:border-primary/50',
                        )}
                      >
                        {checked ? <Check size={11} strokeWidth={2.5} /> : null}
                      </button>
                      <span className="min-w-0 truncate text-foreground" title={document.file_name}>
                        {document.file_name}
                      </span>
                      <span className="flex justify-center whitespace-nowrap">
                        <span
                          className={cn(
                            'inline-flex h-[18px] w-fit items-center rounded-[4px] border px-1.5 text-[11px] leading-none',
                            FORMAT_TONE[format] ??
                              'border-border bg-surface-hover text-muted',
                          )}
                        >
                          {format}
                        </span>
                      </span>
                      <span className="whitespace-nowrap text-center text-[12px] text-muted tabular-nums">
                        {document.pages > 0 ? document.pages : '—'}
                      </span>
                      <span className="whitespace-nowrap text-center text-[12px] text-muted tabular-nums">
                        {formatBytes(document.size_bytes)}
                      </span>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation()
                          if (document.status === 'ready') {
                            openAnalysisMenu(event, document)
                            return
                          }
                          focusDocument(document)
                          if (document.status === 'parsing') {
                            setRightTab('analysis')
                          } else {
                            requestParse(document)
                          }
                        }}
                        aria-haspopup={document.status === 'ready' ? 'menu' : undefined}
                        title={
                          document.status === 'parsing'
                            ? '查看解析进度'
                            : document.status === 'ready'
                              ? '打开建图操作'
                              : document.status === 'error'
                                ? '重试解析'
                                : '开始解析'
                        }
                        className={cn(
                          'mx-auto flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[5px] px-1.5 py-0.5 text-[12px] transition-colors hover:bg-surface-hover',
                          document.status === 'parsing'
                            ? 'text-primary'
                            : document.status === 'error'
                              ? 'text-danger'
                              : 'text-muted hover:text-foreground',
                        )}
                      >
                        <StatusDot state={STATUS_DOT[document.status] ?? 'idle'} />
                        {document.status === 'parsing'
                          ? `解析中 ${document.progress}%`
                          : (STATUS_LABEL[document.status] ?? document.status)}
                        {document.status === 'ready' ? (
                          <ChevronDown size={11} strokeWidth={2} aria-hidden="true" />
                        ) : null}
                      </button>
                      <span className="whitespace-nowrap text-center text-[12px] text-muted tabular-nums">
                        {formatDate(document.created_at)}
                      </span>
                    </div>
                  )
                })}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10">
              <div
                onDragOver={(event) => {
                  event.preventDefault()
                  setDragOver(true)
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(event) => {
                  event.preventDefault()
                  setDragOver(false)
                  void uploadFiles(event.dataTransfer.files)
                }}
                className={`flex w-full max-w-[460px] flex-col items-center gap-4 rounded-[16px] border border-dashed px-6 py-10 text-center transition-colors ${
                  dragOver ? 'border-primary bg-primary-soft/40' : 'border-border-strong bg-surface'
                }`}
              >
                <span className="grid size-12 place-items-center rounded-[14px] bg-primary-soft text-primary">
                  <UploadCloud size={24} strokeWidth={1.7} />
                </span>
                <Button
                  onClick={openFilePicker}
                  disabled={uploading}
                  className="mt-1 min-w-[148px]"
                >
                  {uploading ? '上传中…' : '上传资料'}
                </Button>
                <p className="text-[13px] leading-[1.45] text-muted">支持拖拽 · PDF / Word / Excel</p>
                {uploadError ? (
                  <p role="alert" className="text-[12px] text-danger">
                    {uploadError}
                  </p>
                ) : null}
              </div>
            </div>
          )}
        </section>

        {/* 右栏：资料详情 / 解析与建图 */}
        <aside
          style={{ width: rightWidth }}
          className="relative hidden shrink-0 flex-col border-l border-border bg-surface xl:flex"
        >
          <PanelResizeHandle
            side="left"
            label="调整解析与建图栏宽度"
            onPointerDown={beginResize('right')}
            onReset={() => setRightWidth(DEFAULT_RIGHT_WIDTH)}
          />
          <div className="flex h-12 shrink-0 items-center justify-center border-b border-border px-3">
            <div className="relative grid h-9 w-[228px] grid-cols-2 rounded-full bg-surface-hover/70 p-0.5">
              <span
                aria-hidden="true"
                className={cn(
                  'absolute inset-y-0.5 left-0.5 w-[calc(50%-2px)] rounded-full bg-tab-active shadow-sm transition-transform duration-250 ease-apple',
                  rightTab === 'preview' ? 'translate-x-full' : 'translate-x-0',
                )}
              />
              {(
                [
                  ['analysis', '解析与建图'],
                  ['preview', '原文预览'],
                ] as const
              ).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setRightTab(tab)}
                  className={cn(
                    'relative z-10 rounded-full text-[13px] outline-none transition-colors duration-200 focus-visible:outline-none',
                    rightTab === tab
                      ? 'font-semibold text-tab-active-foreground'
                      : 'font-medium text-muted hover:text-foreground-secondary',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div key={rightTab} className="tab-content flex min-h-0 flex-1 flex-col">
            {rightTab === 'analysis' ? (
              activeDocument ? (
                <DocumentAnalysisPanel document={activeDocument} onRequestParse={requestParse} />
              ) : (
                <AnalysisOverview
                  key={documents.length}
                  documents={documents}
                  onSelectDocument={focusDocument}
                />
              )
            ) : activeDocument ? (
              <DocumentPreviewPanel document={activeDocument} initialPage={previewPage} />
            ) : (
              <PanelEmpty icon={FileText} title="未选择资料" />
            )}
          </div>
        </aside>
      </div>

      {analysisMenu ? (
        <>
          <div
            className="fixed inset-0 z-40"
            onMouseDown={() => setAnalysisMenu(null)}
            aria-hidden="true"
          />
          <div
            role="menu"
            aria-label="建图操作"
            className="fixed z-50 w-[156px] rounded-[9px] border border-border bg-background p-1 shadow-lg"
            style={{ left: analysisMenu.x, top: analysisMenu.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              onClick={chooseRebuild}
              className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-foreground transition-colors hover:bg-surface-hover"
            >
              <RefreshCw size={13} strokeWidth={1.9} aria-hidden="true" />
              重新建图
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={chooseDeleteAnalysis}
              className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-danger transition-colors hover:bg-danger/10"
            >
              <Trash2 size={13} strokeWidth={1.9} aria-hidden="true" />
              删除解析数据
            </button>
          </div>
        </>
      ) : null}

      <DocumentMoveDialog
        documents={moveDocuments}
        onClose={() => setMoveDocuments(null)}
        onMoved={refreshAfterMove}
      />

      <ConfirmDialog
        open={bulkDeleteAnalysisOpen}
        title="删除解析数据？"
        description={`已选的 ${selectedAnalysisDocuments.length} 份资料已抽取的原子事实、实体、关系和向量将被删除；原始文件保留，可重新建图。`}
        error={bulkDeleteAnalysisError ?? undefined}
        confirmText="删除解析数据"
        tone="danger"
        pending={bulkDeleteAnalysisPending}
        onCancel={() => {
          if (bulkDeleteAnalysisPending) return
          setBulkDeleteAnalysisOpen(false)
          setBulkDeleteAnalysisError(null)
        }}
        onConfirm={() => void confirmBulkDeleteAnalysis()}
      />

      <ConfirmDialog
        open={bulkDeleteOpen}
        title="删除资料？"
        description={`已选的 ${selectedDocuments.length} 份资料将被删除，且无法恢复。`}
        pending={bulkDeleting}
        onCancel={() => {
          if (!bulkDeleting) setBulkDeleteOpen(false)
        }}
        onConfirm={() => void confirmBulkDelete()}
      />

      <ConfirmDialog
        open={Boolean(replaceFileName)}
        title="同名资料已存在"
        description={
          replaceFileName
            ? `「${replaceFileName}」已存在，替换后原文件将被覆盖。`
            : undefined
        }
        confirmText="替换"
        tone="primary"
        onCancel={() => answerReplace(false)}
        onConfirm={() => answerReplace(true)}
      />

      <ConfirmDialog
        open={Boolean(deleteAnalysisTarget)}
        title="删除解析数据？"
        description={
          deleteAnalysisTarget
            ? `将删除「${deleteAnalysisTarget.file_name}」已抽取的原子事实、实体、关系和向量；原始文件保留，可重新解析。`
            : undefined
        }
        error={deleteAnalysisError ?? undefined}
        confirmText="删除解析数据"
        tone="danger"
        pending={deleteAnalysisPending}
        onCancel={() => {
          if (deleteAnalysisPending) return
          setDeleteAnalysisTarget(null)
          setDeleteAnalysisError(null)
        }}
        onConfirm={() => void confirmDeleteAnalysis()}
      />

      <ConfirmDialog
        open={Boolean(batchTarget)}
        title="一键建图？"
        description={
          batchTarget
            ? batchTarget.scope === 'selection'
              ? `将对已选的 ${batchTarget.total} 份待建图资料按当前列表顺序依次建图，完成后可在顶部消息中查看；建图会消耗模型 tokens。`
              : `将对当前文件夹「${selectedFolder.name}」中 ${batchTarget.total} 份待建图资料按当前列表顺序依次建图；已建图资料会跳过，完成后可在顶部消息中查看；建图会消耗模型 tokens。`
            : undefined
        }
        error={batchError ?? undefined}
        confirmText="开始建图"
        tone="primary"
        pending={batchPending}
        onCancel={() => {
          if (batchPending) return
          setBatchTarget(null)
          setBatchError(null)
        }}
        onConfirm={() => void confirmBatchParse()}
      />

      <ConfirmDialog
        open={Boolean(parseTarget)}
        title={
          parseTarget?.status === 'ready'
            ? '重新解析？'
            : parseTarget?.status === 'error'
              ? '重试解析？'
              : '开始解析？'
        }
        description={
          parseTarget
            ? parseTarget.status === 'ready'
              ? `「${parseTarget.file_name}」已有解析结果，重新解析会覆盖原结果。`
              : parseTarget.status === 'error'
                ? `重新解析「${parseTarget.file_name}」？`
                : `「${parseTarget.file_name}」将抽取原子事实并构建知识图谱。`
            : undefined
        }
        error={parseError ?? undefined}
        confirmText={
          parseTarget?.status === 'ready'
            ? '重新解析'
            : parseTarget?.status === 'error'
              ? '重试解析'
              : '开始解析'
        }
        tone="primary"
        pending={parsePending}
        onCancel={() => {
          if (parsePending) return
          setParseTarget(null)
          setParseError(null)
        }}
        onConfirm={() => void confirmParse()}
      />
    </div>
  )
}
