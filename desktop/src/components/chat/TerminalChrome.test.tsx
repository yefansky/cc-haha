import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TerminalChrome } from './TerminalChrome'

describe('TerminalChrome', () => {
  it('omits decorative dots and empty title bar', () => {
    const { container } = render(<TerminalChrome><span>output</span></TerminalChrome>)
    expect(container.querySelector('[class*="terminal-danger"]')).toBeNull()
    expect(container.querySelector('[class*="terminal-warning"]')).toBeNull()
    expect(container.querySelector('[class*="terminal-header"]')).toBeNull()
    expect(screen.getByText('output')).toBeTruthy()
  })
  it('retains a meaningful title without decorative dots', () => {
    const { container } = render(<TerminalChrome title="build.log"><span>output</span></TerminalChrome>)
    expect(screen.getByText('build.log')).toBeTruthy()
    expect(container.querySelector('[class*="terminal-danger"]')).toBeNull()
    expect(container.querySelector('[class*="terminal-warning"]')).toBeNull()
  })
})
