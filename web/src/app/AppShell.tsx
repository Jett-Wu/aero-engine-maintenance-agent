import { useEffect, type ReactNode } from 'react'
import { Sidebar } from './Sidebar'
import { TopBar } from './TopBar'
import { useAppStore } from '../store/appStore'

export function AppShell({ children }: { children: ReactNode }) {
  const fetchHealth = useAppStore((state) => state.fetchHealth)
  const theme = useAppStore((state) => state.theme)
  const themeMode = useAppStore((state) => state.themeMode)
  const refreshSystemTheme = useAppStore((state) => state.refreshSystemTheme)

  useEffect(() => {
    void fetchHealth()
  }, [fetchHealth])

  // 顶栏规模卡保持实时：30s 轮询 + 窗口聚焦刷新
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void fetchHealth()
    }, 30_000)
    const onFocus = () => void fetchHealth()
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [fetchHealth])

  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    root.dataset.themeSetting = themeMode
    // 主题切换的 280ms 内给所有元素统一加颜色过渡，避免"生硬跳变"
    root.classList.add('theme-transition')
    const timer = window.setTimeout(() => root.classList.remove('theme-transition'), 340)
    return () => window.clearTimeout(timer)
  }, [theme, themeMode])

  useEffect(() => {
    if (themeMode !== 'system') return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => refreshSystemTheme()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [themeMode, refreshSystemTheme])

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background">
      <TopBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      </div>
    </div>
  )
}
