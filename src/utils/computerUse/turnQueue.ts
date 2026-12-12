/** Shared execution order with cleanup belonging only to participating turns. */
export class ComputerUseTurnQueue {
  private tail: Promise<unknown> = Promise.resolve()
  private turns = new WeakMap<AbortSignal, { closing: boolean; cleanup?: Promise<unknown> }>()

  run<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    let turn = this.turns.get(signal)
    if (turn?.closing) return Promise.reject(new Error('Computer Use turn is already cleaning up'))
    if (!turn) this.turns.set(signal, turn = { closing: false })
    const result = this.tail.then(action)
    this.tail = result.catch(() => undefined)
    return result
  }

  settle<T>(signal: AbortSignal | undefined, cleanup: () => Promise<T>): Promise<T | undefined> {
    const turn = signal && this.turns.get(signal)
    if (!turn) return Promise.resolve(undefined)
    if (turn.cleanup) return turn.cleanup as Promise<T>
    turn.closing = true
    // Place the cleanup into the same order as actions. Never release resources
    // while an earlier action's process exit remains unconfirmed.
    const result = this.tail.then(cleanup)
    turn.cleanup = result
    this.tail = result.catch(() => undefined)
    return result
  }
}
