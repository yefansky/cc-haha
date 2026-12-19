/** Bounded DOM observation inside one explicitly supplied, authorized scope.
 * This module never discovers a browser, grants permission, or sends input. */
export type LiveAssessment = 'actionable' | 'disabled' | 'unknown'
export type WebObserverOptions = {
  document: Document
  root: Element
  windowId: string
  frameId: string
  /** Supplied by the trusted host, not by the recipe or page. */
  authorizedOrigin: string
  signal: AbortSignal
  isAuthorized: () => boolean
  isCurrent: () => boolean
  /** Trusted host must establish that the declared scope has no unobserved opaque subtrees. */
  isCoverageComplete: () => boolean
  /** Host must check visibility, hit target, and current interaction policy. */
  assessLive: (element: Element) => Promise<LiveAssessment>
  maxNodes?: number
  maxDepth?: number
  maxMs?: number
}
type Tree = { role: string; name?: string; value?: string; states?: string[]; ref_id?: string; native_id?: { kind: string; value: string }; children?: Tree[]; subtree_truncated?: boolean }
type Capture = { kind: 'observed'; observation: { observationId: string; windowId: string; frameId: string; snapshot: { window: { id: string }; snapshot_id: string; complete: boolean; ref_count: number; tree: Tree } } } | { kind: 'stopped'; reason: string }

export function createWebObserver(options: WebObserverOptions) {
  const { document: doc, root } = options
  const instance = globalThis.crypto.randomUUID().replaceAll('-', '')
  const maxNodes = Number.isSafeInteger(options.maxNodes) ? Math.min(5000, Math.max(1, options.maxNodes!)) : 1000
  const maxDepth = Number.isSafeInteger(options.maxDepth) ? Math.min(64, Math.max(1, options.maxDepth!)) : 32
  const maxMs = Number.isSafeInteger(options.maxMs) ? Math.min(10000, Math.max(1, options.maxMs!)) : 1000
  let revision = 0, generation = 0, serial = 0, elementSerial = 0, disposed = false
  let live = new Map<string, Element>()
  let liveRevision = -1, liveGeneration = -1, liveComplete = false
  const identities = new WeakMap<Element, string>()
  let mutations: MutationObserver | undefined
  const drain = () => { if (mutations?.takeRecords().length) revision++ }
  // Only inspect protection metadata here; never read a protected element's text or label.
  const protectedSelf = (element: Element): boolean => {
    const tag = element.tagName.toLowerCase()
    const role = (element.getAttribute('role') ?? '').toLowerCase()
    if (/password|protected|secure|sensitive/.test(role)) return true
    for (const name of ['sensitive', 'is_sensitive', 'is_protected', 'protected', 'secure', 'data-sensitive', 'data-protected', 'data-private', 'data-is-sensitive', 'data-is-protected', 'aria-sensitive', 'aria-protected']) {
      if (element.hasAttribute(name) && !['false', '0'].includes((element.getAttribute(name) ?? '').trim().toLowerCase())) return true
    }
    const editable = element.getAttribute('contenteditable')
    if (editable !== null && editable.toLowerCase() !== 'false') return true
    if (tag === 'textarea' || tag === 'select' || (tag === 'form' && element.hasAttribute('autocomplete'))) return true
    if (tag === 'input') {
      const input = element as HTMLInputElement
      if ((element.getAttribute('type') ?? '').toLowerCase() === 'password' || element.hasAttribute('autocomplete') || !input.readOnly) return true
    }
    return role === 'textbox' && element.getAttribute('aria-readonly') !== 'true'
  }
  const unresolvedLabel = (element: Element) => ['aria-labelledby', 'aria-describedby', 'aria-details', 'aria-errormessage'].some(name => element.hasAttribute(name)) || (element.tagName.toLowerCase() === 'label' && element.hasAttribute('for'))
  const safeAncestry = (element: Element) => {
    let depth = 0
    for (let current: Element | null = element; current; current = current.parentElement) {
      if (++depth > 128 || protectedSelf(current) || unresolvedLabel(current)) return false
    }
    return true
  }
  const valid = () => {
    try {
      if (disposed || options.signal.aborted || !options.isAuthorized() || !options.isCurrent()
        || root.ownerDocument !== doc || root.getRootNode() !== doc || !root.isConnected || !doc.defaultView || !safeAncestry(root)) return false
      return doc.defaultView.location.origin !== 'null' && doc.defaultView.location.origin === options.authorizedOrigin
    }
    catch { return false }
  }
  const idFor = (element: Element) => {
    let id = identities.get(element)
    if (!id) { id = `dom-${++elementSerial}`; identities.set(element, id) }
    return id
  }
  let tainted = new WeakSet<Element>()
  const nameFor = (element: Element): { value: string; complete: boolean } => {
    if (tainted.has(element) || !safeAncestry(element)) return { value: '', complete: false }
    const label = element.getAttribute('aria-label')?.trim()
    if (label) return { value: label.slice(0, 256), complete: label.length <= 256 }
    let text = '', count = 0, queued = 0
    const pending: Node[] = []
    for (let child = element.lastChild; child; child = child.previousSibling) { if (++queued > 64) return { value: '', complete: false }; pending.push(child) }
    while (pending.length) {
      const child = pending.pop()!
      if (++count > 64) return { value: '', complete: false }
      if (child.nodeType === 3) {
        if (child.parentElement && !safeAncestry(child.parentElement)) return { value: '', complete: false }
        text += child.nodeValue ?? ''
      }
      else if (child.nodeType === 1) {
        const nested = child as Element, tag = nested.tagName.toLowerCase()
        if (protectedSelf(nested) || unresolvedLabel(nested) || ['script','style','template','input'].includes(tag) || nested.hasAttribute('hidden') || nested.getAttribute('aria-hidden') === 'true') continue
        const style = doc.defaultView!.getComputedStyle(nested)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        for (let inner = nested.lastChild; inner; inner = inner.previousSibling) { if (++queued > 64) return { value: '', complete: false }; pending.push(inner) }
      }
      if (text.length > 256) return { value: '', complete: false }
    }
    return { value: text.trim(), complete: true }
  }
  const roleFor = (element: Element) => {
    const role = element.getAttribute('role')?.trim().toLowerCase()
    if (role) return role
    const tag = element.tagName.toLowerCase()
    if (tag === 'button') return 'button'
    if (tag === 'input' || tag === 'textarea') return 'textfield'
    if (tag === 'a' && element.hasAttribute('href')) return 'link'
    if (tag === 'iframe') return 'frame'
    return 'group'
  }
  const ancestryAllowed = (element: Element) => {
    try {
      let depth = 0
      for (let parent: Element | null = element; parent; parent = parent.parentElement) {
        if (++depth > 128 || protectedSelf(parent) || unresolvedLabel(parent)) return false
        const style = doc.defaultView!.getComputedStyle(parent)
        if (parent.hasAttribute('hidden') || parent.hasAttribute('inert') || parent.getAttribute('aria-hidden') === 'true'
          || parent.getAttribute('aria-disabled') === 'true' || parent.matches(':disabled') || style.display === 'none'
          || style.visibility === 'hidden' || style.pointerEvents === 'none' || (style.opacity !== '' && Number(style.opacity) === 0)) return false
      }
      return true
    } catch { return false }
  }
  function observe(): Capture {
    live.clear(); liveComplete = false
    if (!valid()) { mutations?.disconnect(); mutations = undefined; return { kind: 'stopped', reason: 'scope_unavailable' } }
    if (!mutations) {
      const Observer = doc.defaultView?.MutationObserver
      if (!Observer) return { kind: 'stopped', reason: 'scope_unavailable' }
      mutations = new Observer(() => { revision++ })
      mutations.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
    }
    drain()
    const before = revision, snapshotId = `web${instance}-${++serial}`, deadline = Date.now() + maxMs
    let count = 0, complete = false
    // Identify protected/unresolved subtrees before reading any ancestor label or text.
    tainted = new WeakSet<Element>()
    const pending: Array<{element: Element; ancestors: Element[]; depth: number}> = [{element: root, ancestors: [], depth: 0}]
    let scanned = 0
    while (pending.length) {
      const item = pending.pop()!
      if (++scanned > maxNodes || item.depth > maxDepth || Date.now() >= deadline) { live.clear(); return { kind: 'stopped', reason: 'scope_unavailable' } }
      if (protectedSelf(item.element) || unresolvedLabel(item.element)) {
        tainted.add(item.element); for (const ancestor of item.ancestors) tainted.add(ancestor)
        continue
      }
      for (let child = item.element.lastElementChild; child; child = child.previousElementSibling) {
        if (scanned + pending.length >= maxNodes || item.depth >= maxDepth || Date.now() >= deadline) { live.clear(); return { kind: 'stopped', reason: 'scope_unavailable' } }
        pending.push({element: child, ancestors: [...item.ancestors, item.element], depth: item.depth + 1})
      }
    }
    const visit = (element: Element, depth: number): Tree | undefined => {
      if (++count > maxNodes || depth > maxDepth || Date.now() >= deadline) { complete = false; return undefined }
      const tag = element.tagName.toLowerCase()
      if (protectedSelf(element) || unresolvedLabel(element)) { complete = false; return { role: 'group', states: ['protected'], subtree_truncated: true } }
      if (['script', 'style', 'template', 'noscript'].includes(tag) || element.hasAttribute('hidden') || element.hasAttribute('inert') || element.getAttribute('aria-hidden') === 'true' || (tag === 'input' && (element.getAttribute('type') ?? '').toLowerCase() === 'hidden')) return undefined
      const view = doc.defaultView!
      const style = view.getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden') return undefined
      const role = roleFor(element), name = nameFor(element), node: Tree = { role, native_id: { kind: 'dom_instance', value: idFor(element) } }
      if (!name.complete) { complete = false; node.subtree_truncated = true }
      if (name.value) node.name = name.value
      const disabled = element.matches(':disabled') || !!element.closest('[aria-disabled="true"], [inert]')
      node.states = [disabled ? 'disabled' : 'enabled']
      const input = element as HTMLInputElement
      const sensitive = (tag === 'input' || tag === 'textarea') && ((element.getAttribute('type') ?? '').toLowerCase() === 'password' || element.hasAttribute('autocomplete') || !input.readOnly)
      if (role === 'textfield' && !sensitive && 'value' in element && typeof input.value === 'string') node.value = input.value.slice(0, 4096)
      if (sensitive) node.states.push('protected')
      if (!sensitive && ['button','link','textfield'].includes(role)) {
        const ref = `@${snapshotId}:e${live.size + 1}`; node.ref_id = ref; live.set(ref, element)
      }
      // A frame or shadow subtree is not silently treated as a complete observation.
      if (tag === 'iframe' || element.shadowRoot) { node.subtree_truncated = true; complete = false; return node }
      const children: Tree[] = []
      let child = element.firstElementChild
      while (child) {
        if (count >= maxNodes || depth >= maxDepth || Date.now() >= deadline) { complete = false; node.subtree_truncated = true; break }
        const item = visit(child, depth + 1); if (item) children.push(item)
        child = child.nextElementSibling
      }
      if (children.length) node.children = children
      if (!complete && (count > maxNodes || depth >= maxDepth)) node.subtree_truncated = true
      return node
    }
    try {
      complete = options.isCoverageComplete() === true
      const child = visit(root, 0)
      drain()
      if (!child || !valid() || revision !== before) { live.clear(); return { kind: 'stopped', reason: 'scope_changed' } }
      generation++; liveRevision = revision; liveGeneration = generation; liveComplete = complete
      return { kind: 'observed', observation: { observationId: `web-observation-${instance}-${generation}`, windowId: options.windowId, frameId: options.frameId,
        snapshot: { window: { id: options.windowId }, snapshot_id: snapshotId, complete, ref_count: live.size,
          tree: { role: 'window', name: options.frameId, children: [child] } } } }
    } catch { live.clear(); return { kind: 'stopped', reason: 'observation_unavailable' } }
  }
  async function resolveAction(ref: string, observationId: string): Promise<{ kind: 'resolved'; element: Element } | { kind: 'stopped'; reason: string }> {
    drain()
    if (!valid()) { mutations?.disconnect(); mutations = undefined; live.clear(); liveComplete = false; return { kind: 'stopped', reason: 'stale_or_unauthorized' } }
    const element = live.get(ref)
    if (!liveComplete || !element || observationId !== `web-observation-${instance}-${liveGeneration}` || revision !== liveRevision || !element.isConnected || element.ownerDocument !== doc || !root.contains(element) || !ancestryAllowed(element)) return { kind: 'stopped', reason: 'stale_or_unauthorized' }
    const capturedGeneration = liveGeneration, capturedRevision = liveRevision
    try {
      let timer: ReturnType<typeof setTimeout> | undefined
      const assessment = await Promise.race([
        options.assessLive(element),
        new Promise<LiveAssessment>(resolve => { timer = setTimeout(() => resolve('unknown'), maxMs) }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      drain()
      if (!valid() || !liveComplete || liveGeneration !== capturedGeneration || liveRevision !== capturedRevision || live.get(ref) !== element || observationId !== `web-observation-${instance}-${liveGeneration}` || revision !== capturedRevision || !element.isConnected || !root.contains(element) || !ancestryAllowed(element)) return { kind: 'stopped', reason: 'stale_or_unauthorized' }
      if (assessment !== 'actionable') return { kind: 'stopped', reason: assessment }
      return { kind: 'resolved', element }
    } catch { return { kind: 'stopped', reason: 'assessment_unavailable' } }
  }
  function isFresh(observationId: string) {
    drain()
    return valid() && liveComplete && observationId === `web-observation-${instance}-${liveGeneration}` && revision === liveRevision && ancestryAllowed(root)
  }
  return { observe, resolveAction, isFresh, dispose() { disposed = true; live.clear(); liveComplete = false; mutations?.disconnect() } }
}

/** Conservative live hit test. The caller still owns authorization and dispatch. */
export async function assessDomTarget(element: Element): Promise<LiveAssessment> {
  try {
    const doc = element.ownerDocument, view = doc.defaultView
    if (!view || !element.isConnected) return 'unknown'
    if (element.matches(':disabled') || element.closest('[inert], [aria-disabled="true"]')) return 'disabled'
    try { if (view.frameElement) return 'unknown' } catch { return 'unknown' }
    for (let parent: Element | null = element; parent; parent = parent.parentElement) {
      const style = view.getComputedStyle(parent)
      if (parent.hasAttribute('hidden') || parent.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none' || (style.opacity !== '' && Number(style.opacity) === 0)) return 'unknown'
    }
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return 'unknown'
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
    if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight || typeof doc.elementFromPoint !== 'function') return 'unknown'
    const hit = doc.elementFromPoint(x, y)
    return hit && (hit === element || element.contains(hit)) ? 'actionable' : 'unknown'
  } catch { return 'unknown' }
}
