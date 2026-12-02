import { create } from 'zustand'
import { fetchHealth, type KgHealth } from '../features/knowledge/api'

export type AskMode = 'ask' | 'risk'
/** 三态主题：与参考站一致，点击图标循环「跟随系统 → 浅色 → 深色」 */
export type ThemeMode = 'light' | 'dark' | 'system'
export type Theme = 'light' | 'dark'
type HealthState = 'idle' | 'loading' | 'ready' | 'error'

function systemTheme(): Theme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function resolveTheme(mode: ThemeMode): Theme {
  return mode === 'system' ? systemTheme() : mode
}

function applyTheme(theme: Theme, mode: ThemeMode) {
  document.documentElement.dataset.theme = theme
  document.documentElement.dataset.themeSetting = mode
  try {
    localStorage.setItem('theme', mode)
  } catch {
    /* 忽略无痕模式等写入失败 */
  }
}

function initialThemeMode(): ThemeMode {
  const stored = document.documentElement.dataset.themeSetting
  return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system'
}

function initialTheme(): Theme {
  const stored = document.documentElement.dataset.theme
  if (stored === 'light' || stored === 'dark') return stored
  return resolveTheme(initialThemeMode())
}

/** 与参考站一致：system → light → dark → system */
function nextThemeMode(mode: ThemeMode): ThemeMode {
  if (mode === 'system') return 'light'
  if (mode === 'light') return 'dark'
  return 'system'
}

function initialSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem('aero-engine-maintenance-agent-sidebar') === 'collapsed'
  } catch {
    return false
  }
}

interface AppState {
  health: KgHealth | null
  healthState: HealthState
  healthError: string | null
  fetchHealth: () => Promise<void>

  mode: AskMode
  setMode: (mode: AskMode) => void

  themeMode: ThemeMode
  theme: Theme
  setThemeMode: (mode: ThemeMode) => void
  cycleTheme: () => void
  refreshSystemTheme: () => void

  sidebarCollapsed: boolean
  toggleSidebar: () => void

  pendingPrompt: string | null
  queuePrompt: (text: string, mode?: AskMode) => void
  consumePrompt: () => void
}

export const useAppStore = create<AppState>((set, get) => ({
  health: null,
  healthState: 'idle',
  healthError: null,
  fetchHealth: async () => {
    if (get().healthState === 'loading') return
    set({ healthState: 'loading', healthError: null })
    try {
      const health = await fetchHealth()
      set({ health, healthState: 'ready' })
    } catch (error) {
      set({
        healthState: 'error',
        healthError: error instanceof Error ? error.message : '请求失败',
      })
    }
  },

  mode: 'ask',
  setMode: (mode) => set({ mode }),

  themeMode: initialThemeMode(),
  theme: initialTheme(),
  setThemeMode: (mode) => {
    const theme = resolveTheme(mode)
    applyTheme(theme, mode)
    set({ themeMode: mode, theme })
  },
  cycleTheme: () => {
    const mode = nextThemeMode(get().themeMode)
    const theme = resolveTheme(mode)
    applyTheme(theme, mode)
    set({ themeMode: mode, theme })
  },
  refreshSystemTheme: () => {
    if (get().themeMode !== 'system') return
    const theme = systemTheme()
    applyTheme(theme, 'system')
    set({ theme })
  },

  sidebarCollapsed: initialSidebarCollapsed(),
  toggleSidebar: () => {
    const next = !get().sidebarCollapsed
    try {
      localStorage.setItem('aero-engine-maintenance-agent-sidebar', next ? 'collapsed' : 'expanded')
    } catch {
      /* 忽略写入失败 */
    }
    set({ sidebarCollapsed: next })
  },

  pendingPrompt: null,
  queuePrompt: (text, mode) =>
    set((state) => ({ pendingPrompt: text, mode: mode ?? state.mode })),
  consumePrompt: () => set({ pendingPrompt: null }),
}))
