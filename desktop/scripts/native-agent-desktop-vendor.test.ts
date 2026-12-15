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
// Tracked integration patches at d7779f11: initial import c28c76111 and follow-up d6a926dfb.
// The digest below fixes their actual contents, not just the set of changed paths.
const localPatches = [
  'Cargo.lock',
  'README.md',
  'crates/core/src/adapter/input.rs',
  'crates/core/src/adapter/system.rs',
  'crates/core/src/commands/helpers.rs',
  'crates/core/src/commands/mod.rs',
  'crates/core/src/commands/notification_identity_tests.rs',
  'crates/core/src/commands/press.rs',
  'crates/core/src/commands/press_window_tests.rs',
  'crates/core/src/commands/screenshot.rs',
  'crates/core/src/commands/screenshot_tests.rs',
  'crates/core/src/commands/status.rs',
  'crates/core/src/context/mod.rs',
  'crates/core/src/cursor_overlay/mod.rs',
  'crates/core/src/cursor_overlay/submit.rs',
  'crates/core/src/lib.rs',
  'crates/core/src/ref_action/mod.rs',
  'crates/core/src/ref_action/ref_action_single.rs',
  'crates/core/src/response/output.rs',
  'crates/core/src/session/mod.rs',
  'crates/core/src/session/tree.rs',
  'crates/core/src/session/tree_tests.rs',
  'crates/core/src/storage/private_file_ops.rs',
  'crates/core/src/system/mod.rs',
  'crates/linux/src/system/overlay/cursor_overlay_draw.rs',
  'crates/windows/Cargo.toml',
  'crates/windows/src/actions/chain.rs',
  'crates/windows/src/actions/dispatch.rs',
  'crates/windows/src/actions/dispatch_r2_tests.rs',
  'crates/windows/src/actions/dispatch_tests.rs',
  'crates/windows/src/actions/input_envelope_parity_tests.rs',
  'crates/windows/src/actions/mod.rs',
  'crates/windows/src/actions/mutation.rs',
  'crates/windows/src/actions/physical_keyboard.rs',
  'crates/windows/src/actions/physical_keyboard_tests.rs',
  'crates/windows/src/actions/physical_target.rs',
  'crates/windows/src/actions/value_write.rs',
  'crates/windows/src/adapter.rs',
  'crates/windows/src/input/clipboard/clipboard_write.rs',
  'crates/windows/src/input/drag.rs',
  'crates/windows/src/input/drag_state.rs',
  'crates/windows/src/input/elevation.rs',
  'crates/windows/src/input/elevation_tests.rs',
  'crates/windows/src/input/keyboard/keyboard_event.rs',
  'crates/windows/src/input/keyboard/keyboard_event_tests.rs',
  'crates/windows/src/input/keyboard/keyboard_send.rs',
  'crates/windows/src/input/keyboard/keyboard_text.rs',
  'crates/windows/src/input/keyboard/keyboard_text_tests.rs',
  'crates/windows/src/input/mod.rs',
  'crates/windows/src/input/mouse/mod.rs',
  'crates/windows/src/input/mouse/mouse_click_guard.rs',
  'crates/windows/src/input/mouse/mouse_coord_tests.rs',
  'crates/windows/src/input/mouse/mouse_modifier.rs',
  'crates/windows/src/input/mouse/mouse_modifier_tests.rs',
  'crates/windows/src/input/mouse/mouse_send.rs',
  'crates/windows/src/input/mouse/mouse_tests.rs',
  'crates/windows/src/input/release_state.rs',
  'crates/windows/src/lib.rs',
  'crates/windows/src/notifications/actions_tests.rs',
  'crates/windows/src/system/adapter.rs',
  'crates/windows/src/system/app_ops.rs',
  'crates/windows/src/system/capture/capture_envelope_parity_tests.rs',
  'crates/windows/src/system/capture/capture_routing_parity_tests.rs',
  'crates/windows/src/system/capture/mod.rs',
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
  'crates/windows/src/system/display_tests.rs',
  'crates/windows/src/system/interaction_lease/directory.rs',
  'crates/windows/src/system/interaction_lease/directory_tests.rs',
  'crates/windows/src/system/key_dispatch.rs',
  'crates/windows/src/system/key_dispatch_hooks.rs',
  'crates/windows/src/system/key_dispatch_tests.rs',
  'crates/windows/src/system/launch.rs',
  'crates/windows/src/system/launch_path.rs',
  'crates/windows/src/system/mod.rs',
  'crates/windows/src/system/private_file/mod.rs',
  'crates/windows/src/system/private_file/replace.rs',
  'crates/windows/src/system/private_file/replace_tests.rs',
  'crates/windows/src/system/private_file/tests.rs',
  'crates/windows/src/system/shell/shell_surface_kinds.rs',
  'crates/windows/src/system/shell/shell_surface_raise.rs',
  'crates/windows/src/tree/walk/walker.rs',
  'crates/windows/src/tree/walk/walker_source.rs',
  'crates/windows/src/tree/walk/walker_source_tests.rs',
  'src/batch/mod.rs',
  'src/cli/contract_command_surface_tests.rs',
  'src/cli/contract_tests.rs',
  'src/cli/doc_literal_drift_tests.rs',
  'src/cli/mod.rs',
  'src/cli/root.rs',
  'src/cli_args/actions.rs',
  'src/cli_args/mod.rs',
  'src/cli_args/mod_tests.rs',
  'src/cli_args/system.rs',
  'src/command_policy/mod.rs',
  'src/command_policy/tests.rs',
  'src/dispatch/app_window.rs',
  'src/dispatch/cursor_overlay_lifecycle_tests.rs',
  'src/dispatch/mod.rs',
  'src/dispatch/observation.rs',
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
    const patchDigests: string[] = []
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
      const normalized = content.toString('utf8').replaceAll('\r\n', '\n')
      patchDigests.push(`${name}\0${createHash('sha256').update(normalized).digest('hex')}\n`)
    }
    expect(changed.sort()).toEqual([...localPatches].sort())
    expect(createHash('sha256').update(patchDigests.sort().join('')).digest('hex'))
      .toBe('95ce8f4c05a780799fe46e0dad0f86d2ba26c42d0880fc0ec2a6aa32dbe1666b')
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
