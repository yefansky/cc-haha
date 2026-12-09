import { useEffect, useRef, useState } from 'react'
import { useMobileBack } from './useMobileBack'

/** Keep transient, per-page navigation history without closing or recreating tabs. */
export function useMobileTabBack(enabled: boolean, activeId: string | null, tabIds: string[], activate: (id: string) => void): void {
  const [history, setHistory] = useState<string[]>([])
  const previous = useRef<string | null>(null)
  const returning = useRef(false)
  const tabsRef = useRef(tabIds)
  tabsRef.current = tabIds

  useEffect(() => {
    if (!enabled) {
      previous.current = null
      returning.current = false
      setHistory([])
      return
    }
    const from = previous.current
    previous.current = activeId
    if (returning.current) { returning.current = false; return }
    if (from && activeId && from !== activeId) {
      setHistory(current => [...current.filter(id => tabsRef.current.includes(id)), from].slice(-50))
    }
  }, [activeId, enabled])

  let targetIndex = history.length - 1
  while (targetIndex >= 0 && (history[targetIndex] === activeId || !tabIds.includes(history[targetIndex]!))) targetIndex--
  useMobileBack(enabled && targetIndex >= 0, () => {
    const target = history[targetIndex]
    if (!target) return
    returning.current = true
    setHistory(current => current.slice(0, targetIndex))
    activate(target)
  }, () => null, -10)
}
