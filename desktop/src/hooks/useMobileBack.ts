import { useEffect, useRef } from 'react'

type Entry = { element: () => HTMLElement | null; close: () => void; priority: number; order: number }
const entries = new Set<Entry>()
let sequence = 0

function stack(element: HTMLElement | null): number[] {
  const result: number[] = []
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    let value = style.zIndex
    const variable = value.match(/^var\((--[^)]+)\)$/)?.[1]
    if (variable) value = getComputedStyle(document.documentElement).getPropertyValue(variable)
    const z = Number.parseInt(value, 10)
    if (Number.isFinite(z)) result.unshift(z)
  }
  return result
}

function compare(a: Entry, b: Entry): number {
  const ae = a.element(), be = b.element()
  if (ae && be && ae !== be) {
    if (ae.contains(be)) return -1
    if (be.contains(ae)) return 1
    const as = stack(ae), bs = stack(be)
    for (let i = 0; i < Math.max(as.length, bs.length); i++) {
      const difference = (as[i] ?? 0) - (bs[i] ?? 0)
      if (difference) return difference
    }
    const position = ae.compareDocumentPosition(be)
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1
  }
  return a.priority - b.priority || a.order - b.order
}

/** Called by the Android shell. A single back action closes exactly one registered layer. */
export function handleMobileBack(): boolean {
  const candidates = [...entries].filter(entry => {
    const el = entry.element()
    return el ? el.isConnected && !el.closest('[inert], [aria-hidden="true"]') : entry.priority < 0
  })
  candidates.sort(compare)
  const top = candidates[candidates.length - 1]
  if (!top) return false
  top.close()
  return true
}

declare global { interface Window { ccHahaHandleBack?: () => boolean } }
if (typeof window !== 'undefined') window.ccHahaHandleBack = handleMobileBack

export function useMobileBack(open: boolean, close: () => void, element: () => HTMLElement | null, priority = 0): void {
  const closeRef = useRef(close)
  const elementRef = useRef(element)
  closeRef.current = close
  elementRef.current = element
  useEffect(() => {
    if (!open) return
    const entry: Entry = { close: () => closeRef.current(), element: () => elementRef.current(), priority, order: ++sequence }
    entries.add(entry)
    return () => { entries.delete(entry) }
  }, [open, priority])
}
