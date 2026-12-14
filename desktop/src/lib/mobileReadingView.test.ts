import { afterEach, describe, expect, it } from 'vitest'
import { captureMobileReadingView, offlineReadingStyles, waitForReadingMarkup } from './mobileReadingView'

afterEach(() => {
  document.head.querySelector('#snapshot-test-css')?.remove()
  document.body.replaceChildren()
})

describe('visual mobile reading snapshots', () => {
  it('waits for asynchronous diagrams before saving the rendered markup', async () => {
    const root = document.createElement('div')
    root.innerHTML = '<div data-reading-render-pending></div>'
    let completed = false
    const ready = waitForReadingMarkup(root, new AbortController().signal).then(() => { completed = true })
    await Promise.resolve()
    expect(completed).toBe(false)
    root.innerHTML = '<svg></svg>'
    await ready
    expect(completed).toBe(true)
  })

  it('keeps the exact renderer fonts local and removes external style resources', () => {
    expect(offlineReadingStyles([
      "src: url('../assets/inter-latin-ext-AbC.woff2');",
      'src: url(/fonts/material-symbols-outlined.woff2);',
      'background: url(https://site.invalid/remote.png);',
    ].join('\n'))).toBe([
      'src: url("/assets/inter-latin-ext.woff2");',
      'src: url("/assets/material-symbols-outlined.woff2");',
      'background: url("");',
    ].join('\n'))
  })

  it('preserves rendered markup and composer geometry without retaining the draft', () => {
    const style = document.createElement('style')
    style.id = 'snapshot-test-css'
    style.textContent = '.chat-scroll-area { overflow-y: auto }'
    document.head.append(style)
    document.body.innerHTML = '<div class="app-shell"><div class="chat-scroll-area">' +
      '<div data-virtual-spacer="top"></div><article data-chat-render-item-key="temporary">' +
      '<ul><li>A <strong>rendered</strong> <code>report.md</code></li></ul></article>' +
      '<div data-virtual-spacer="bottom"></div></div>' +
      '<div data-composer-editor contenteditable="true"><p>private draft</p></div></div>'
    const scroll = document.querySelector<HTMLElement>('.chat-scroll-area')!
    Object.defineProperty(scroll.querySelector('[data-virtual-spacer="top"]'), 'offsetHeight', { value: 80 })
    scroll.scrollTop = 125
    const view = captureMobileReadingView(scroll, new Map([['temporary', 'stable']]))!
    expect(view.scrollTop).toBe(45)
    expect(view.bottomClipped).toBe(true)
    expect(view.html).toContain('<ul><li>A <strong>rendered</strong> <code>report.md</code></li></ul>')
    expect(view.html).toContain('data-key="stable"')
    expect(view.html).toContain('contenteditable="false"')
    expect(view.html).toContain('<p><br></p>')
    expect(view.html).not.toContain('private draft')
    expect(view.html).not.toContain('data-virtual-spacer')
    expect(document.querySelector('[data-composer-editor]')?.textContent).toBe('private draft')
  })
})
