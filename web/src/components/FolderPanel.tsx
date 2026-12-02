import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Inbox,
  LayoutGrid,
  MoreHorizontal,
  X,
} from 'lucide-react'
import { cn } from '../lib/cn'
import { ConfirmDialog } from './ConfirmDialog'
import {
  createFolder,
  deleteFolder,
  fetchFolders,
  moveFolder,
  renameFolder,
  type LibraryFolder,
} from '../features/library/api'

interface FolderPanelProps {
  selectedId: string
  onSelect: (folder: LibraryFolder) => void
  refreshKey?: number
}

const ALL_ID = 'all'
const UNCATEGORIZED_ID = 'uncategorized'

type MenuPosition = { x: number; y: number }

export function FolderPanel({ selectedId, onSelect, refreshKey = 0 }: FolderPanelProps) {
  const [folders, setFolders] = useState<LibraryFolder[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [creatingParentId, setCreatingParentId] = useState<string | null | undefined>(undefined)
  const [createName, setCreateName] = useState('新建文件夹')
  const [createError, setCreateError] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameName, setRenameName] = useState('')
  const [movingIds, setMovingIds] = useState<string[] | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<LibraryFolder | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [rowMenu, setRowMenu] = useState<{ id: string; pos: MenuPosition } | null>(null)
  const [topMenu, setTopMenu] = useState<MenuPosition | null>(null)
  const createRef = useRef<HTMLInputElement>(null)
  const renameRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    try {
      const list = await fetchFolders()
      setFolders(list)
      setError(null)
      return list
    } catch (err) {
      setError(err instanceof Error ? err.message : '文件夹加载失败')
      return []
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  useEffect(() => {
    if (creatingParentId !== undefined) createRef.current?.select()
  }, [creatingParentId])

  useEffect(() => {
    if (renamingId) renameRef.current?.select()
  }, [renamingId])

  const childrenMap = useMemo(() => {
    const map = new Map<string | null, LibraryFolder[]>()
    for (const folder of folders) {
      const list = map.get(folder.parent_id) ?? []
      list.push(folder)
      map.set(folder.parent_id, list)
    }
    return map
  }, [folders])

  const roots = (childrenMap.get(null) ?? []).filter(
    (folder) => folder.id !== UNCATEGORIZED_ID && folder.id !== ALL_ID,
  )
  const totalDocuments = useMemo(
    () => folders.reduce((sum, folder) => sum + folder.document_count, 0),
    [folders],
  )
  const allFolder = useMemo<LibraryFolder>(
    () => ({
      id: ALL_ID,
      name: '全部资料',
      parent_id: null,
      is_system: true,
      document_count: totalDocuments,
    }),
    [totalDocuments],
  )
  const uncategorized = useMemo<LibraryFolder>(
    () =>
      folders.find((folder) => folder.id === UNCATEGORIZED_ID) ?? {
        id: UNCATEGORIZED_ID,
        name: '未分类',
        parent_id: null,
        is_system: true,
        document_count: 0,
      },
    [folders],
  )

  useEffect(() => {
    if (loading || !folders.length) return
    const current =
      selectedId === ALL_ID
        ? allFolder
        : folders.find((folder) => folder.id === selectedId) ?? uncategorized
    if (current) onSelect(current)
  }, [allFolder, folders, loading, onSelect, selectedId, uncategorized])

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-folder-id="${selectedId}"]`)
    node?.scrollIntoView({ block: 'nearest' })
  }, [folders, selectedId])

  const countOf = useCallback(
    (folderId: string): number => {
      const own = folders.find((folder) => folder.id === folderId)?.document_count ?? 0
      const children = folders.filter((folder) => folder.parent_id === folderId)
      return own + children.reduce((sum, child) => sum + countOf(child.id), 0)
    },
    [folders],
  )

  const descendantsOf = useCallback(
    (folderId: string): Set<string> => {
      const result = new Set<string>()
      const walk = (parent: string) => {
        for (const folder of folders) {
          if (folder.parent_id === parent && !result.has(folder.id)) {
            result.add(folder.id)
            walk(folder.id)
          }
        }
      }
      walk(folderId)
      return result
    },
    [folders],
  )

  const beginCreate = (parentId: string | null) => {
    setCreatingParentId(parentId)
    setCreateName('新建文件夹')
    setCreateError(null)
    setRowMenu(null)
    if (parentId) {
      setCollapsed((current) => {
        const next = new Set(current)
        next.delete(parentId)
        return next
      })
    }
  }

  const cancelCreate = () => {
    setCreatingParentId(undefined)
    setCreateError(null)
  }

  const handleCreate = async () => {
    if (creatingParentId === undefined) return
    const name = createName.trim()
    if (!name) return
    try {
      const before = new Set(folders.map((folder) => folder.id))
      const list = await createFolder(name, creatingParentId)
      setFolders(list)
      setCreateError(null)
      setCreatingParentId(undefined)
      const created = list.find((folder) => !before.has(folder.id))
      if (created) onSelect(created)
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : '新建文件夹失败')
    }
  }

  const handleRename = async (folder: LibraryFolder) => {
    const name = renameName.trim()
    if (!name || name === folder.name) {
      setRenamingId(null)
      return
    }
    try {
      const list = await renameFolder(folder.id, name)
      setFolders(list)
      setRenamingId(null)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败')
    }
  }

  const removeFolder = async (folder: LibraryFolder) => {
    setDeleting(true)
    try {
      const list = await deleteFolder(folder.id)
      setFolders(list)
      setError(null)
      if (folder.id === selectedId) {
        const next = list.find((item) => item.id === UNCATEGORIZED_ID)
        if (next) onSelect(next)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败')
    } finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }

  const moveSelected = async (parentId: string | null) => {
    if (!movingIds?.length) return
    try {
      let list = folders
      for (const id of movingIds) list = await moveFolder(id, parentId)
      setFolders(list)
      setMovingIds(null)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '移动失败')
    }
  }

  const handleCreateKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void handleCreate()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      cancelCreate()
    }
  }

  const openRowMenu = (event: React.MouseEvent, folder: LibraryFolder) => {
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    setRowMenu({
      id: folder.id,
      pos: {
        x: Math.min(rect.right - 8, window.innerWidth - 156),
        y: Math.min(rect.bottom + 4, window.innerHeight - 156),
      },
    })
  }

  const renderCreateRow = (depth: number): ReactNode => (
    <div style={{ paddingLeft: 6 + depth * 14 }} className="py-0.5">
      <div className="flex h-8 items-center gap-1 rounded-[6px] border border-primary/40 bg-background px-1">
        <span className="size-4 shrink-0" aria-hidden="true" />
        <Folder size={15} strokeWidth={1.7} className="shrink-0 text-muted" />
        <input
          ref={createRef}
          value={createName}
          onChange={(event) => {
            setCreateName(event.target.value)
            if (createError) setCreateError(null)
          }}
          onKeyDown={handleCreateKey}
          aria-label="新建文件夹名称"
          className="h-6 min-w-0 flex-1 bg-transparent px-1 text-[13px] text-foreground outline-none"
        />
        <button
          type="button"
          onClick={() => void handleCreate()}
          disabled={!createName.trim()}
          aria-label="确认新建"
          className="grid size-6 shrink-0 place-items-center rounded-[4px] text-foreground-secondary hover:bg-surface-hover hover:text-primary disabled:pointer-events-none disabled:text-muted"
        >
          <Check size={14} strokeWidth={2.2} />
        </button>
        <button
          type="button"
          onClick={cancelCreate}
          aria-label="取消新建"
          className="grid size-6 shrink-0 place-items-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground"
        >
          <X size={14} strokeWidth={2} />
        </button>
      </div>
      {createError ? (
        <p
          role="alert"
          style={{ paddingLeft: 22 }}
          className="pt-0.5 text-[12px] leading-[1.4] text-danger"
        >
          {createError}
        </p>
      ) : null}
    </div>
  )

  const renderRow = (folder: LibraryFolder, depth: number): ReactNode => {
    const children = childrenMap.get(folder.id) ?? []
    const isSelected = folder.id === selectedId
    const isExpanded = !collapsed.has(folder.id)

    return (
      <Fragment key={folder.id}>
        <div
          data-folder-id={folder.id}
          className={cn(
            'group relative flex h-8 items-center gap-1 rounded-[6px] pr-1 text-[13px] transition-colors duration-100',
            isSelected
              ? 'bg-primary-soft text-primary'
              : 'text-foreground-secondary hover:bg-surface-hover hover:text-foreground',
          )}
          style={{ paddingLeft: 6 + depth * 14 }}
          onClick={() => onSelect(folder)}
          onDoubleClick={() => {
            setRenamingId(folder.id)
            setRenameName(folder.name)
          }}
        >
          <Folder size={15} strokeWidth={1.7} className="shrink-0" />

          {renamingId === folder.id ? (
            <input
              ref={renameRef}
              value={renameName}
              onChange={(event) => setRenameName(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onBlur={() => void handleRename(folder)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleRename(folder)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setRenamingId(null)
                }
              }}
              aria-label="重命名文件夹"
              className="ml-1 h-6 min-w-0 flex-1 rounded-[4px] border border-primary/50 bg-background px-1 text-[13px] text-foreground outline-none"
            />
          ) : (
            <span className="ml-1 min-w-0 flex-1 truncate" title={folder.name}>
              {folder.name}
            </span>
          )}

          <span className="grid w-3 shrink-0 place-items-center">
            {children.length ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation()
                  setCollapsed((current) => {
                    const next = new Set(current)
                    if (next.has(folder.id)) next.delete(folder.id)
                    else next.add(folder.id)
                    return next
                  })
                }}
                aria-label={isExpanded ? '折叠' : '展开'}
                className="grid size-3 place-items-center rounded text-muted hover:text-foreground"
              >
                {isExpanded ? (
                  <ChevronDown size={12} strokeWidth={2} />
                ) : (
                  <ChevronRight size={12} strokeWidth={2} />
                )}
              </button>
            ) : null}
          </span>

          <span className="relative flex h-5 w-4 shrink-0 items-center justify-end">
            <span
              className={cn(
                'text-[12px] tabular-nums',
                isSelected ? 'text-primary/70' : 'text-muted',
                'group-hover:hidden',
              )}
            >
              {countOf(folder.id)}
            </span>
            <button
              type="button"
              onClick={(event) => openRowMenu(event, folder)}
              aria-label={`${folder.name} 更多操作`}
              className="hidden size-4 place-items-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground group-hover:grid focus-visible:grid"
            >
              <MoreHorizontal size={14} strokeWidth={2} />
            </button>
          </span>
        </div>

        {isExpanded && creatingParentId === folder.id ? renderCreateRow(depth + 1) : null}
        {isExpanded ? children.map((child) => renderRow(child, depth + 1)) : null}
      </Fragment>
    )
  }

  const renderSystemRow = (folder: LibraryFolder, icon: ReactNode) => {
    const isSelected = folder.id === selectedId
    return (
      <div
        data-folder-id={folder.id}
        onClick={() => onSelect(folder)}
        className={cn(
          'flex h-8 items-center gap-1 rounded-[6px] px-1.5 text-[13px] transition-colors duration-100',
          isSelected
            ? 'bg-primary-soft text-primary'
            : 'text-foreground-secondary hover:bg-surface-hover hover:text-foreground',
        )}
      >
        {icon}
        <span className="ml-1 min-w-0 flex-1 truncate" title={folder.name}>
          {folder.name}
        </span>
        <span
          className={cn(
            'pr-1 text-[12px] tabular-nums',
            isSelected ? 'text-primary/70' : 'text-muted',
          )}
        >
          {folder.document_count}
        </span>
      </div>
    )
  }

  const moveTargets = useMemo(() => {
    if (!movingIds) return []
    const excluded = new Set<string>(movingIds)
    for (const id of movingIds) {
      for (const child of descendantsOf(id)) excluded.add(child)
    }
    return folders.filter((folder) => !excluded.has(folder.id))
  }, [descendantsOf, folders, movingIds])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3">
        <h2 className="text-[13px] font-medium text-foreground-secondary">文件夹</h2>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => {
              const selected = folders.find((folder) => folder.id === selectedId)
              beginCreate(selected && !selected.is_system ? selected.id : null)
            }}
            aria-label="新建文件夹"
            title="新建文件夹"
            className="grid size-7 place-items-center rounded-[6px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
          >
            <FolderPlus size={15} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              setTopMenu({
                x: Math.min(rect.right - 8, window.innerWidth - 136),
                y: Math.min(rect.bottom + 4, window.innerHeight - 96),
              })
            }}
            aria-label="文件夹更多操作"
            title="文件夹更多操作"
            className="grid size-7 place-items-center rounded-[6px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
          >
            <MoreHorizontal size={15} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {error ? (
        <div className="flex items-start justify-between gap-2 border-b border-danger/20 bg-danger/8 px-3 py-1.5 text-[12px] leading-[1.5] text-danger">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="关闭提示">
            <X size={13} strokeWidth={2} />
          </button>
        </div>
      ) : null}

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-0.5 py-2">
        {loading ? (
          <p className="px-3 py-2 text-[12px] text-muted">加载中…</p>
        ) : (
          <>
            {renderSystemRow(
              allFolder,
              <LayoutGrid size={15} strokeWidth={1.7} className="shrink-0" />,
            )}
            {renderSystemRow(
              uncategorized,
              <Inbox size={15} strokeWidth={1.7} className="shrink-0" />,
            )}

            <div className="my-2 border-t border-border" />
            <p className="px-1.5 pb-1 text-[13px] text-muted">我的文件夹</p>
            {creatingParentId === null ? renderCreateRow(0) : null}
            {roots.length ? (
              roots.map((folder) => renderRow(folder, 0))
            ) : creatingParentId !== null ? (
              <p className="px-1.5 py-1 text-[12px] text-muted">还没有文件夹</p>
            ) : null}
          </>
        )}
      </div>

      {topMenu ? (
        <>
          <div className="fixed inset-0 z-40" onMouseDown={() => setTopMenu(null)} aria-hidden="true" />
          <div
            className="fixed z-50 w-[128px] rounded-[8px] border border-border bg-background p-1 shadow-md"
            style={{ left: topMenu.x, top: topMenu.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => {
                setCollapsed(new Set())
                setTopMenu(null)
              }}
              className="flex h-7 w-full items-center rounded-[5px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
            >
              全部展开
            </button>
            <button
              type="button"
              onClick={() => {
                setCollapsed(new Set(folders.map((folder) => folder.id)))
                setTopMenu(null)
              }}
              className="flex h-7 w-full items-center rounded-[5px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
            >
              全部折叠
            </button>
          </div>
        </>
      ) : null}

      {rowMenu ? (
        <>
          <div className="fixed inset-0 z-40" onMouseDown={() => setRowMenu(null)} aria-hidden="true" />
          <div
            className="fixed z-50 w-[144px] rounded-[8px] border border-border bg-background p-1 shadow-md"
            style={{ left: rowMenu.pos.x, top: rowMenu.pos.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            {(() => {
              const folder = folders.find((item) => item.id === rowMenu.id)
              if (!folder) return null
              return (
                <>
                  <button
                    type="button"
                    onClick={() => beginCreate(folder.id)}
                    className="flex h-7 w-full items-center rounded-[5px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
                  >
                    新建子文件夹
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRenamingId(folder.id)
                      setRenameName(folder.name)
                      setRowMenu(null)
                    }}
                    className="flex h-7 w-full items-center rounded-[5px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMovingIds([folder.id])
                      setRowMenu(null)
                    }}
                    className="flex h-7 w-full items-center rounded-[5px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
                  >
                    移动
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRowMenu(null)
                      setDeleteTarget(folder)
                    }}
                    className="flex h-7 w-full items-center rounded-[5px] px-2 text-left text-[13px] text-danger hover:bg-danger/8"
                  >
                    删除
                  </button>
                </>
              )
            })()}
          </div>
        </>
      ) : null}

      {movingIds ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4"
          onMouseDown={() => setMovingIds(null)}
        >          <div
            className="w-[320px] overflow-hidden rounded-[14px] border border-border bg-background shadow-md"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex h-11 items-center justify-between border-b border-border px-4 text-[13px] font-medium text-foreground">
              移动到
              <button
                type="button"
                onClick={() => setMovingIds(null)}
                aria-label="关闭"
                className="grid size-6 place-items-center rounded-[5px] text-muted hover:bg-surface-hover hover:text-foreground"
              >
                <X size={14} strokeWidth={2} />
              </button>
            </div>
            <div className="max-h-[320px] overflow-y-auto p-2">
              <button
                type="button"
                onClick={() => void moveSelected(null)}
                className="flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
              >
                <Inbox size={15} strokeWidth={1.7} />
                根目录
              </button>
              {moveTargets.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => void moveSelected(folder.id)}
                  className="flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] text-foreground-secondary hover:bg-surface-hover hover:text-foreground"
                >
                  <Folder size={15} strokeWidth={1.7} />
                  <span className="truncate">{folder.name}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除文件夹？"
        description={
          deleteTarget ? `「${deleteTarget.name}」删除后无法恢复。` : undefined
        }
        pending={deleting}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => {
          if (deleteTarget) void removeFolder(deleteTarget)
        }}
      />
    </div>
  )
}
