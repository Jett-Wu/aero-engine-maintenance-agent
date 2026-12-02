import { lazy, Suspense } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { AppShell } from './app/AppShell'

const HomePage = lazy(() => import('./pages/HomePage').then((module) => ({ default: module.HomePage })))
const AskPage = lazy(() => import('./pages/AskPage').then((module) => ({ default: module.AskPage })))
const GraphPage = lazy(() => import('./pages/GraphPage').then((module) => ({ default: module.GraphPage })))
const LibraryPage = lazy(() => import('./pages/LibraryPage').then((module) => ({ default: module.LibraryPage })))
const HelpPage = lazy(() => import('./pages/HelpPage').then((module) => ({ default: module.HelpPage })))

function AnimatedRoutes() {
  const location = useLocation()

  return (
    <div
      key={location.pathname}
      className="page-in flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <Suspense fallback={<div className="flex flex-1 items-center justify-center text-[14px] text-muted">正在打开页面…</div>}>
        <Routes location={location}>
          <Route path="/" element={<HomePage />} />
          <Route path="/ask" element={<AskPage />} />
          <Route path="/graph" element={<GraphPage />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/help" element={<HelpPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </div>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AppShell>
        <AnimatedRoutes />
      </AppShell>
    </BrowserRouter>
  )
}
