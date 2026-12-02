import { Link } from 'react-router-dom'
import { Moon, Sun, SunMoon } from 'lucide-react'
import { BRAND } from '../branding'
import { BrandMark } from '../components/BrandMark'
import { GlobalSearch } from '../components/GlobalSearch'
import { NotificationBell } from '../components/NotificationBell'
import { StatusDot } from '../components/StatusDot'
import { TopStats } from '../components/TopStats'
import { SIDEBAR_WIDTH } from './layout'
import { useAppStore, type ThemeMode } from '../store/appStore'

const THEME_LABEL: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
}

export function TopBar() {
  const themeMode = useAppStore((state) => state.themeMode)
  const cycleTheme = useAppStore((state) => state.cycleTheme)
  const healthState = useAppStore((state) => state.healthState)
  const fetchHealth = useAppStore((state) => state.fetchHealth)

  const ThemeIcon = themeMode === 'light' ? Sun : themeMode === 'dark' ? Moon : SunMoon
  const label = THEME_LABEL[themeMode]

  return (
    <header className="flex h-16 shrink-0 items-center border-b border-border bg-background">
      <div
        className="flex shrink-0 items-center pl-[22px]"
        style={{ width: SIDEBAR_WIDTH }}
      >
        <Link
          to="/"
          title={`${BRAND.name} · 首页`}
          aria-label={`${BRAND.name} 首页`}
          className="rounded-[10px] outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <BrandMark size={56} />
        </Link>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-4 pr-3 lg:pr-4">
        <GlobalSearch />

        <div className="ml-auto flex items-center gap-3">
          <TopStats />

          {healthState === 'error' ? (
            <button
              type="button"
              onClick={() => void fetchHealth()}
              className="flex items-center gap-2 rounded-full bg-danger/8 px-3 py-1.5 text-[13px] font-medium text-danger transition-colors duration-150 ease-apple hover:bg-danger/12"
            >
              <StatusDot state="error" />
              <span className="hidden lg:inline">服务未连接</span>
            </button>
          ) : null}

          <div className="ml-2 flex items-center gap-0.5">
            <NotificationBell />

            <button
              type="button"
              onClick={cycleTheme}
              title={`外观：${label}（点击切换）`}
              aria-label={`外观：${label}（点击切换）`}
              className="grid size-10 place-items-center rounded-full text-foreground-secondary transition-colors duration-150 ease-apple hover:bg-surface-hover hover:text-primary"
            >
              <span key={themeMode} className="theme-icon-enter grid place-items-center">
                <ThemeIcon size={22} strokeWidth={1.7} />
              </span>
            </button>
          </div>
        </div>
      </div>
    </header>
  )
}
