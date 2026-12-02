import { Fragment } from 'react'
import { formatCount } from '../features/knowledge/api'
import { useAppStore } from '../store/appStore'

const ITEMS = [
  { label: '文档', key: 'documents' },
  { label: '原子事实', key: 'atomic_knowledge' },
  { label: '实体', key: 'entities' },
  { label: '关系', key: 'triples' },
] as const

/** 顶栏右侧的实时规模组（数据来自 /api/kg/health，随 store 更新）。 */
export function TopStats() {
  const health = useAppStore((state) => state.health)

  // 刷新期间保留上一次数据，避免轮询时闪烁消失；首次加载前不渲染
  if (!health) return null

  // 0 是合法值：空库时要显示 0，而不是隐藏或 "—"
  const countOf = (key: (typeof ITEMS)[number]['key']) => {
    const value = health.graph?.[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }

  return (
    <div
      className="hidden items-center gap-2.5 lg:flex"
      aria-label="知识库规模（实时）"
      title="实时规模，30s 自动刷新"
    >
      {ITEMS.map(({ label, key }, index) => (
        <Fragment key={key}>
          {index > 0 ? (
            <span aria-hidden="true" className="h-[18px] w-px shrink-0 bg-border-strong" />
          ) : null}
          <span className="flex items-baseline gap-1.5 whitespace-nowrap">
            <span className="text-[15px] font-medium leading-none text-foreground-secondary">{label}</span>
            <span className="text-[18px] font-semibold leading-none tabular-nums text-foreground">
              {formatCount(countOf(key))}
            </span>
          </span>
        </Fragment>
      ))}
    </div>
  )
}
