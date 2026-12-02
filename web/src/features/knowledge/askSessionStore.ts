import { create } from 'zustand'
import type { AskContext, AskResponse } from './api'

export type AskPhase = 'idle' | 'loading' | 'ready' | 'error'

export interface AskImage {
  id: string
  name: string
  dataUrl: string
}

export interface AskTurn {
  question: string
  at: number | null
  result: AskResponse
  images?: AskImage[]
}

interface AskSessionState {
  question: string | null
  questionAt: number | null
  questionImages: AskImage[]
  submittedMode: 'ask' | 'risk'
  text: string
  turns: AskTurn[]
  result: AskResponse | null
  referenceResult: AskResponse | null
  error: string | null
  phase: AskPhase
  context?: AskContext
  setSession: (patch: Partial<Omit<AskSessionState, 'setSession' | 'reset'>>) => void
  reset: () => void
}

const STORAGE_KEY = 'aero-engine-maintenance-agent-ask-session-v1'
const initial = {
  question: null,
  questionAt: null,
  questionImages: [] as AskImage[],
  submittedMode: 'ask' as const,
  text: '',
  turns: [] as AskTurn[],
  result: null,
  referenceResult: null,
  error: null,
  phase: 'idle' as AskPhase,
  context: undefined,
}

function loadSession(): Partial<AskSessionState> {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<AskSessionState>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveSession(state: Partial<AskSessionState>) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // A long conversation can exceed the storage quota; the in-memory session
    // still works for this page, and the next turn can retry persistence.
  }
}

export const useAskSessionStore = create<AskSessionState>((set, get) => ({
  ...initial,
  ...loadSession(),
  setSession: (patch) => {
    set(patch)
    const next = { ...get(), ...patch }
    saveSession({
      question: next.question,
      questionAt: next.questionAt,
      questionImages: next.questionImages,
      submittedMode: next.submittedMode,
      text: next.text,
      turns: next.turns,
      result: next.result,
      referenceResult: next.referenceResult,
      error: next.error,
      phase: next.phase,
      context: next.context,
    })
  },
  reset: () => {
    set({ ...initial })
    try {
      sessionStorage.removeItem(STORAGE_KEY)
    } catch {
      /* ignore storage failures */
    }
  },
}))
