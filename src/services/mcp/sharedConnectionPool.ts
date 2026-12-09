type Entry<T> = { controller: AbortController; refs: number; settled: boolean; value?: T; promise: Promise<T>; retired: boolean }

/** Experimental ownership primitive; no production integration. */
export class SharedConnectionPool<T extends object> {
  private readonly entries = new Map<string, Entry<T>[]>()
  private readonly cleanup = new Set<Promise<void>>()
  private readonly cleanupByKey = new Map<string, Promise<void>>()
  constructor(private readonly create: (key: string, signal: AbortSignal) => Promise<T>, private readonly close: (value: T) => Promise<void>) {}

  acquire(key: string): { value: Promise<T>; release: () => void } {
    const entries = this.entries.get(key) ?? []
    this.entries.set(key, entries)
    let entry = entries.find(e => !e.retired)
    if (!entry) {
      const controller = new AbortController()
      entry = { controller, refs: 0, settled: false, retired: false, promise: undefined as unknown as Promise<T> }
      const created = entry
      entries.push(created)
      const predecessor = this.cleanupByKey.get(key)
      created.promise = Promise.resolve().then(async () => {
        if (predecessor) await predecessor
        if (controller.signal.aborted) throw new Error('Connection acquisition cancelled')
        return this.create(key, controller.signal)
      }).then(value => {
        created.value = value
        created.settled = true
        this.reap(key)
        return value
      }, error => {
        created.settled = true
        created.retired = true
        this.reap(key)
        throw error
      })
      // A subscriber may release before awaiting its result.
      void created.promise.catch(() => {})
    }
    const selected = entry
    selected.refs++
    let released = false
    return { value: selected.promise, release: () => {
      if (released) return
      released = true
      selected.refs--
      if (selected.refs === 0) { selected.retired = true; if (!selected.settled) selected.controller.abort() }
      this.reap(key)
    } }
  }

  /** Retire a cached generation; existing subscribers keep their ownership. */
  invalidate(key: string): void {
    for (const entry of this.entries.get(key) ?? []) entry.retired = true
    this.reap(key)
  }

  private reap(key: string): void {
    const entries = this.entries.get(key)
    if (!entries || entries.some(e => !e.settled)) return
    const active = new Set(entries.filter(e => e.refs > 0).map(e => e.value))
    const closed = new Set<T>()
    for (const entry of entries) {
      if (entry.refs === 0 && entry.value && !active.has(entry.value) && !closed.has(entry.value)) {
        closed.add(entry.value)
        const pending = Promise.resolve().then(() => this.close(entry.value!))
        this.cleanup.add(pending)
        const previous = this.cleanupByKey.get(key)
        const chain = previous ? Promise.all([previous, pending]).then(() => {}) : pending
        this.cleanupByKey.set(key, chain)
        void pending.finally(() => this.cleanup.delete(pending)).catch(() => {})
        void chain.then(() => { if (this.cleanupByKey.get(key) === chain) this.cleanupByKey.delete(key) }, () => {})
      }
    }
    const remaining = entries.filter(e => e.refs > 0)
    if (remaining.length) this.entries.set(key, remaining)
    else this.entries.delete(key)
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const entries = [...this.entries.values()].flat()
      if (entries.some(entry => entry.refs > 0)) return false
      if ([...this.cleanupByKey.values()].length && this.cleanup.size === 0) return false
      const pending = [...entries.filter(entry => !entry.settled).map(entry => entry.promise), ...this.cleanup]
      if (!pending.length) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      let timer: ReturnType<typeof setTimeout> | undefined
      const settled = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), remaining) }),
      ])
      if (timer) clearTimeout(timer)
      if (!settled) return false
    }
  }

  async waitForCleanup(timeoutMs: number): Promise<boolean> {
    if (!this.cleanup.size) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([Promise.allSettled([...this.cleanup]).then(results => results.every(result => result.status === 'fulfilled')), new Promise<false>(r => { timer = setTimeout(() => r(false), timeoutMs) })]) }
    finally { if (timer) clearTimeout(timer) }
  }
}
