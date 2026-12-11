// @vitest-environment node

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENT_DESKTOP_UPSTREAM_COMMIT } from './native-agent-desktop'

const sourceRoot = path.resolve(import.meta.dirname, '../../native/agent-desktop')
const upstream = JSON.parse(readFileSync(path.join(sourceRoot, 'UPSTREAM.json'), 'utf8')) as {
  commit: string
  files: Record<string, string>
}
// Recorded upstream-file patches through native tree e96be23690801aab1e3353b111c46d39706793d0 (0a3af861e).
const localPatches = [
  'Cargo.lock',
  'crates/core/src/commands/status.rs',
  'crates/core/src/cursor_overlay/mod.rs',
  'crates/core/src/cursor_overlay/submit.rs',
  'crates/core/src/lib.rs',
  'crates/core/src/session/mod.rs',
  'crates/core/src/session/tree.rs',
  'crates/core/src/session/tree_tests.rs',
  'crates/core/src/storage/private_file_ops.rs',
  'crates/linux/src/system/overlay/cursor_overlay_draw.rs',
  'crates/windows/Cargo.toml',
  'crates/windows/src/actions/chain.rs',
  'crates/windows/src/actions/dispatch.rs',
  'crates/windows/src/actions/dispatch_r2_tests.rs',
  'crates/windows/src/actions/dispatch_tests.rs',
  'crates/windows/src/actions/mod.rs',
  'crates/windows/src/actions/mutation.rs',
  'crates/windows/src/actions/value_write.rs',
  'crates/windows/src/adapter.rs',
  'crates/windows/src/input/clipboard/clipboard_write.rs',
  'crates/windows/src/input/drag.rs',
  'crates/windows/src/input/keyboard/keyboard_text.rs',
  'crates/windows/src/input/mouse/mod.rs',
  'crates/windows/src/lib.rs',
  'crates/windows/src/system/adapter.rs',
  'crates/windows/src/system/cursor_overlay/caret_mark.rs',
  'crates/windows/src/system/cursor_overlay/child.rs',
  'crates/windows/src/system/cursor_overlay/discover.rs',
  'crates/windows/src/system/cursor_overlay/discover_tests.rs',
  'crates/windows/src/system/cursor_overlay/framing.rs',
  'crates/windows/src/system/cursor_overlay/geometry.rs',
  'crates/windows/src/system/cursor_overlay/geometry_tests.rs',
  'crates/windows/src/system/cursor_overlay/mod.rs',
  'crates/windows/src/system/cursor_overlay/monitors.rs',
  'crates/windows/src/system/cursor_overlay/pipe_name.rs',
  'crates/windows/src/system/cursor_overlay/presentation.rs',
  'crates/windows/src/system/cursor_overlay/retire.rs',
  'crates/windows/src/system/cursor_overlay/retire_tests.rs',
  'crates/windows/src/system/cursor_overlay/schedule.rs',
  'crates/windows/src/system/cursor_overlay/schedule_tests.rs',
  'crates/windows/src/system/cursor_overlay/server.rs',
  'crates/windows/src/system/cursor_overlay/session_state_tests.rs',
  'crates/windows/src/system/cursor_overlay/spawn.rs',
  'crates/windows/src/system/cursor_overlay/surface_host.rs',
  'crates/windows/src/system/cursor_overlay/transport.rs',
  'crates/windows/src/system/cursor_overlay/transport_tests.rs',
  'crates/windows/src/system/cursor_overlay/window.rs',
  'crates/windows/src/system/launch_path.rs',
  'crates/windows/src/system/mod.rs',
  'crates/windows/src/system/private_file/mod.rs',
  'crates/windows/src/system/private_file/replace.rs',
  'crates/windows/src/system/private_file/replace_tests.rs',
  'crates/windows/src/system/private_file/tests.rs',
  'crates/windows/src/tree/live_read.rs',
  'crates/windows/src/tree/observe.rs',
  'crates/windows/src/tree/walk/walker.rs',
  'crates/windows/src/tree/walk/walker_enumerate.rs',
  'crates/windows/src/tree/walk/walker_source.rs',
  'src/batch/mod.rs',
  'src/cli/doc_literal_drift_tests.rs',
  'src/cli/mod.rs',
  'src/cli_args/system.rs',
  'src/command_policy/mod.rs',
  'src/command_policy/tests.rs',
  'src/dispatch/cursor_overlay_lifecycle_tests.rs',
  'src/dispatch/mod.rs',
  'src/dispatch/session.rs',
  'src/main.rs',
  'src/tests/windows_private_file_install.rs',
  'tests/e2e-windows/scenarios/Interaction.ps1',
  'tests/fixture-app-windows/FixtureCardsClicks.cs',
]

describe('vendored agent-desktop source', () => {
  it('keeps every original source byte except the recorded integration patches', () => {
    expect(upstream.commit).toBe(AGENT_DESKTOP_UPSTREAM_COMMIT)
    const changed: string[] = []
    for (const [name, expectedHash] of Object.entries(upstream.files)) {
      // Repository instructions are intentionally not imported with the vendor tree.
      // Preserve the original upstream manifest, including its AGENTS.md digest.
      if (name === 'AGENTS.md') continue
      const content = readFileSync(path.join(sourceRoot, name))
      if (createHash('sha256').update(content).digest('hex') === expectedHash) continue
      // Git may check out text with CRLF. Keep the original digest for binary data.
      const text = content.toString('utf8')
      if (text.includes('\r\n') && Buffer.from(text, 'utf8').equals(content)
        && createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex') === expectedHash) continue
      changed.push(name)
    }
    expect(changed.sort()).toEqual([...localPatches].sort())
  })

  it('retains every literal compile-time include used by upstream Rust tests and embedded skills', () => {
    for (const name of Object.keys(upstream.files).filter(name => name.endsWith('.rs'))) {
      const source = readFileSync(path.join(sourceRoot, name), 'utf8')
      for (const match of source.matchAll(/include_(?:str|bytes)!\s*\(\s*"([^"]+)"/g)) {
        const dependency = path.resolve(sourceRoot, path.dirname(name), match[1])
        expect(() => readFileSync(dependency), `${name} includes ${match[1]}`).not.toThrow()
      }
    }
  })

  it('keeps the product arrow coordinates tied to the Swift helper reference', () => {
    const rust = readFileSync(path.join(sourceRoot, 'crates/core/src/cursor_overlay/product_cursor.rs'), 'utf8')
    // Snapshot from upstream ef8fea5 native/cu-helper VirtualCursorStyle.swift;
    // the Windows-only port does not import the macOS helper.
    const points = [[0, 0], [0, 16.5], [4, 12.7], [6.6, 18.5], [9.2, 17.4], [6.6, 11.6], [11.6, 11.2]]
    expect(points).toHaveLength(7)
    for (const [x, y] of points.slice(1)) {
      if (x !== 0) expect(rust).toContain(`${x.toFixed(1)} * 22.0 / 19.0`)
      expect(rust).toContain(`${y.toFixed(1)} * 22.0 / 19.0`)
    }
  })
})
