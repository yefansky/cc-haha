export type MainWindowStartupOptions = {
  load: () => Promise<void>
  beforeReveal: () => void
  reveal: () => void
  onLoadFailure: (error: unknown) => void
  loadTimeoutMs?: number
}

export const DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS = 15_000

export type MainWindowStartupResult =
  | { loaded: true }
  | { loaded: false, error: unknown }

export async function loadAndRevealMainWindow({
  load,
  beforeReveal,
  reveal,
  onLoadFailure,
  loadTimeoutMs = DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS,
}: MainWindowStartupOptions): Promise<MainWindowStartupResult> {
  let loaded = true
  let loadError: unknown
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      load(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(
          `Electron renderer did not finish loading within ${loadTimeoutMs}ms`,
        )), loadTimeoutMs)
      }),
    ])
  } catch (error) {
    loaded = false
    loadError = error
  } finally {
    if (timeout) clearTimeout(timeout)
  }

  beforeReveal()
  reveal()

  if (!loaded) {
    onLoadFailure(loadError)
    return { loaded: false, error: loadError }
  }
  return { loaded: true }
}
