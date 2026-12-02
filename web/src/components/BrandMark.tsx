import { cn } from '../lib/cn'

/** 发动机横图的内容宽高比（1536×1024 原图裁切后约 1.45） */
const CONTENT_ASPECT = 1.439

interface BrandMarkProps {
  /** 组合宽度（px）；高度按内容比例自动换算 */
  size?: number
  className?: string
}

/** 航空发动机（用户提供的剖面图），按品牌主色重上色、透明底。 */
export function BrandMark({ size = 56, className }: BrandMarkProps) {
  return (
    <img
      src="/brand/engine-mark.png"
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn('shrink-0 select-none object-contain', className)}
      style={{ width: size, height: Math.round(size / CONTENT_ASPECT) }}
    />
  )
}
