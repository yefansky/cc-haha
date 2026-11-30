import type { ReactNode } from 'react'

type Props = {
  title?: string
  children: ReactNode
  className?: string
}

/** Tool output container; show the title bar only when it carries useful information. */
export function TerminalChrome({ title, children, className = '' }: Props) {
  return (
    <div className={`overflow-hidden rounded-[var(--radius-xl)] border border-[var(--color-terminal-border)] bg-[var(--color-terminal-bg)] ${className}`}>
      {title && (
        <div className="border-b border-[var(--color-terminal-border)] bg-[var(--color-terminal-header)] px-3 py-1.5">
          <span className="block truncate font-mono text-[12.5px] font-medium text-[var(--color-terminal-muted)]">{title}</span>
        </div>
      )}
      {/* Content */}
      <div className="bg-[var(--color-terminal-bg)] text-[var(--color-terminal-fg)]">
        {children}
      </div>
    </div>
  )
}
