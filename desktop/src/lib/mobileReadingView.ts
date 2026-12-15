const FRAME_LIMIT = 1_000_000
const BUNDLED_FONTS = [
  'material-symbols-outlined', 'inter-latin-ext', 'jetbrains-mono-latin-ext',
  'manrope-latin-ext', 'noto-serif-sc-latin-ext', 'inter-latin',
  'jetbrains-mono-latin', 'manrope-latin', 'noto-serif-sc-latin',
]

export async function waitForReadingMarkup(root: HTMLElement, signal: AbortSignal) {
  const hasPendingContent = () => root.querySelector('[data-reading-render-pending]') !== null
  if (signal.aborted || !hasPendingContent()) return
  await new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      if (!hasPendingContent()) finish()
    })
    const timeout = window.setTimeout(finish, 5000)
    function finish() {
      observer.disconnect()
      window.clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    observer.observe(root, { childList: true, subtree: true })
    signal.addEventListener('abort', finish, { once: true })
  })
}

export function offlineReadingStyles(css: string) {
  return css.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_whole, _quote: string, raw: string) => {
    const file = raw.split('/').at(-1)?.split(/[?#]/, 1)[0] ?? ''
    const bundled = BUNDLED_FONTS.find((name) =>
      file === name + '.woff2' || (file.startsWith(name + '-') && file.endsWith('.woff2')))
    if (bundled) return 'url("/assets/' + bundled + '.woff2")'
    if (/^data:(?:image|font)\//i.test(raw)) return 'url("' + raw + '")'
    return 'url("")'
  })
}

let cachedSheets: CSSStyleSheet[] = []
let cachedRuleCounts: number[] = []
let cachedCss = ''

export function currentReadingStyles() {
  const sheets: CSSStyleSheet[] = []
  const rules: CSSRuleList[] = []
  for (const sheet of Array.from(document.styleSheets)) {
    if (sheet.disabled) continue
    try {
      sheets.push(sheet)
      rules.push(sheet.cssRules)
    } catch {
      sheets.pop() // External stylesheets may be unreadable under the browser's origin policy.
    }
  }
  if (!cachedCss || sheets.length !== cachedSheets.length || sheets.some((sheet, i) =>
    sheet !== cachedSheets[i] || rules[i]?.length !== cachedRuleCounts[i])) {
    cachedSheets = sheets
    cachedRuleCounts = rules.map((list) => list.length)
    cachedCss = offlineReadingStyles(rules.flatMap((list) =>
      Array.from(list, (rule) => rule.cssText).filter((rule) => !rule.startsWith('@import')).join('\n'),
    ).join('\n'))
  }
  return cachedCss
}

function freezeReadingImages(original: HTMLElement, copy: HTMLElement) {
  const originals = original.querySelectorAll<HTMLImageElement>('img')
  copy.querySelectorAll<HTMLImageElement>('img').forEach((image, index) => {
    const live = originals[index]
    if (!live) return
    image.removeAttribute('srcset')
    const source = live.currentSrc || live.getAttribute('src') || ''
    if (source.startsWith('data:image/') && source.length < 150_000) {
      image.src = source
      return
    }
    image.removeAttribute('src')
    if (!live.complete || !live.naturalWidth) return
    const rect = live.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return
    image.style.width = rect.width + 'px'
    image.style.height = rect.height + 'px'
    try {
      const scale = Math.min(1.5, 800 / Math.max(rect.width, rect.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(rect.width * scale))
      canvas.height = Math.max(1, Math.round(rect.height * scale))
      canvas.getContext('2d')?.drawImage(live, 0, 0, canvas.width, canvas.height)
      const data = canvas.toDataURL('image/webp', .88)
      if (data.length < 120_000) image.src = data
    } catch {
      // Keep the already measured place for images whose bytes cannot be read offline.
    }
  })
}

export function captureMobileReadingView(scroller: HTMLElement, keys: ReadonlyMap<string, string>) {
  const shell = scroller.closest<HTMLElement>('.app-shell')
  if (!shell) return null
  const css = currentReadingStyles()
  if (!css) return null
  const copy = shell.cloneNode(true) as HTMLElement
  const scrolling = copy.querySelector<HTMLElement>('.chat-scroll-area')
  if (!scrolling) return null
  scrolling.dataset.readingScroll = 'true'
  freezeReadingImages(shell, copy)
  copy.querySelectorAll('script,iframe,object,embed,link,base,meta').forEach((node) => node.remove())
  copy.querySelectorAll<HTMLElement>('[data-chat-render-item-key]').forEach((row) => {
    const key = row.dataset.chatRenderItemKey ?? ''
    row.dataset.key = keys.get(key) ?? key
  })
  copy.querySelectorAll<HTMLElement>('[contenteditable]').forEach((element) => {
    if (element.getAttribute('contenteditable') === 'true' && element.matches('[data-composer-editor]')) {
      // Keep the live composer's paragraph and height even when its input is frozen.
      element.style.opacity = '1'
    }
    element.setAttribute('contenteditable', 'false')
    if (element.matches('[data-composer-editor]') && element.dataset.empty !== 'true') {
      const empty = document.createElement('p')
      empty.append(document.createElement('br'))
      element.dataset.empty = 'true'
      element.replaceChildren(empty)
    }
  })
  copy.querySelectorAll('input,textarea').forEach((element) => {
    element.removeAttribute('value')
    if (element.matches('textarea')) element.replaceChildren()
  })
  const topSpacer = scroller.querySelector<HTMLElement>('[data-virtual-spacer="top"]')
  scrolling.querySelectorAll('[data-virtual-spacer]').forEach((node) => node.remove())
  const html = copy.outerHTML
  const root = document.documentElement
  const view = {
    html, css,
    bottomClipped: Boolean(scroller.querySelector('[data-virtual-spacer="bottom"]')),
    scrollTop: Math.max(0, scroller.scrollTop - (topSpacer?.offsetHeight ?? 0)),
    theme: root.dataset.theme ?? '',
    touch: root.hasAttribute('data-touch-h5'),
    language: root.lang,
    zoom: root.style.getPropertyValue('--app-zoom'),
    colorScheme: root.style.colorScheme,
  }
  return JSON.stringify(view).length <= FRAME_LIMIT ? view : null
}
