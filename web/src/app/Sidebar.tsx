import { NavLink, useLocation } from 'react-router-dom'
import {
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  HelpCircle,
  Home,
  MessageSquare,
  Share2,
  User,
} from 'lucide-react'
import { cn } from '../lib/cn'
import { SIDEBAR_COLLAPSED_WIDTH, SIDEBAR_WIDTH } from './layout'
import { useAppStore } from '../store/appStore'

const NAV = [
  { to: '/', label: '首页', icon: Home, end: true },
  { to: '/ask', label: '问答研判', icon: MessageSquare },
  { to: '/graph', label: '知识图谱', icon: Share2 },
  { to: '/library', label: '文档库', icon: FolderOpen },
  { to: '/help', label: '使用指南', icon: HelpCircle },
]

const ROW_HEIGHT = 52
const ROW_GAP = 6
const ROW_STEP = ROW_HEIGHT + ROW_GAP

export function Sidebar() {
  const { pathname } = useLocation()
  const collapsed = useAppStore((state) => state.sidebarCollapsed)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)

  const activeIndex = NAV.findIndex((item) =>
    item.end ? pathname === item.to : pathname.startsWith(item.to),
  )

  return (
    <aside
      className={cn(
        'relative hidden shrink-0 flex-col border-r border-border bg-surface md:flex',
        'transition-[width] duration-200 ease-apple',
      )}
      style={{ width: collapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_WIDTH }}
    >
      <nav
        className="relative flex-1 pb-4 pt-2"
        aria-label="主导航"
      >
        <div className="relative">
          {activeIndex >= 0 ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-[52px] transition-transform duration-[360ms] ease-apple"
              style={{ transform: `translateY(${activeIndex * ROW_STEP}px)` }}
            >
              {/* 左侧竖线（贴侧栏最左缘） */}
              <span className="absolute left-0 top-1/2 h-7 w-[3px] -translate-y-1/2 rounded-r-full bg-primary" />
            </span>
          ) : null}

          <div className="relative flex flex-col gap-1.5">
            {NAV.map(({ to, label, icon: Icon, end }) => (
              <NavLink
                key={to}
                to={to}
                end={end}
                aria-label={label}
                className={({ isActive }) =>
                  cn(
                    'group relative z-10 flex h-[52px] items-center gap-3 pl-[22px] pr-3 text-[15px]',
                    'transition-colors duration-200 ease-apple',
                    isActive ? 'text-primary' : 'text-foreground-secondary hover:text-foreground',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <Icon size={22} strokeWidth={isActive ? 2.1 : 1.7} className="shrink-0" />
                    <span
                      className={cn(
                        'relative inline-block whitespace-nowrap transition-opacity duration-150 ease-apple',
                        isActive && 'font-semibold',
                        collapsed ? 'pointer-events-none opacity-0' : 'opacity-100',
                      )}
                    >
                      {label}
                    </span>
                    {collapsed ? (
                      <span
                        className={cn(
                          'pointer-events-none absolute left-full top-1/2 z-50 ml-2 -translate-y-1/2',
                          'whitespace-nowrap rounded-[7px] border border-border bg-surface px-2.5 py-1.5',
                          'text-[14px] font-normal text-foreground opacity-0 shadow-md',
                          'transition-opacity duration-150 group-hover:opacity-100',
                        )}
                      >
                        {label}
                      </span>
                    ) : null}
                  </>
                )}
              </NavLink>
            ))}
          </div>
        </div>
      </nav>

      {/* 侧栏右边整条边缘：点击任意位置展开/收起（箭头仍保留为可见控制） */}
      <button
        type="button"
        onClick={toggleSidebar}
        tabIndex={-1}
        aria-hidden="true"
        title={collapsed ? '展开侧栏' : '收起侧栏'}
        className="group peer absolute inset-y-0 right-0 z-10 w-2 cursor-pointer appearance-none border-0 bg-transparent focus-visible:outline-none"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 -right-px w-[2px] bg-transparent transition-colors duration-150 ease-apple group-hover:bg-primary/40"
        />
      </button>

      <button
        type="button"
        onClick={toggleSidebar}
        aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
        title={collapsed ? '展开侧栏' : '收起侧栏'}
        className="absolute -right-[11px] top-1/2 z-20 grid h-8 w-[22px] -translate-y-1/2 place-items-center rounded-full border border-border bg-background text-muted shadow-sm transition-colors duration-150 ease-apple hover:border-primary/30 hover:text-primary peer-hover:border-primary/30 peer-hover:text-primary"
      >
        {collapsed ? (
          <ChevronRight size={13} strokeWidth={2} />
        ) : (
          <ChevronLeft size={13} strokeWidth={2} />
        )}
      </button>

      <div className="border-t border-border p-2">
        <div
          className={cn('flex h-10 items-center', collapsed ? 'justify-center' : 'gap-2.5 px-2')}
          title={collapsed ? 'Admin' : undefined}
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-full border border-border bg-surface-hover text-muted">
            <User size={16} strokeWidth={1.7} />
          </span>
          {collapsed ? null : (
            <span className="min-w-0 flex-1 truncate text-[14px] font-semibold leading-none text-foreground">
              Admin
            </span>
          )}
        </div>
      </div>
    </aside>
  )
}
