import { useEffect } from 'react'
import { BRAND } from '../branding'

const SUFFIX = BRAND.name

export function usePageTitle(title: string) {
  useEffect(() => {
    document.title = title ? `${title} · ${SUFFIX}` : SUFFIX
  }, [title])
}
