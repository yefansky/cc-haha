import { expect, test } from 'bun:test'
import { computerUseHookAliases } from './hookAliases.js'
const desktop = 'mcp__computer-use__desktop'
const names = (command: string, args: string[] = []) => computerUseHookAliases(desktop, { command, args })

test('equivalent operations select only their corresponding legacy hook names', () => {
  for (const [command, alias] of Object.entries({ screenshot: 'screenshot', type: 'type', press: 'key',
    'mouse-move': 'mouse_move', hover: 'mouse_move', drag: 'left_click_drag', 'mouse-wheel': 'scroll',
    launch: 'open_application', 'clipboard-get': 'read_clipboard', 'clipboard-set': 'write_clipboard',
    'clipboard-clear': 'write_clipboard', wait: 'wait' })) {
    expect(names(command)).toEqual([`mcp__computer-use__${alias}`])
  }
  expect(names('mouse-click', ['--xy=1,2'])).toEqual(['mcp__computer-use__left_click'])
  expect(names('mouse-click', ['--xy=1,2', '--button=right'])).toEqual(['mcp__computer-use__right_click'])
  expect(names('mouse-click', ['--xy=1,2', '--button', 'middle'])).toEqual(['mcp__computer-use__middle_click'])
  expect(names('mouse-click', ['--xy=1,2', '--count=2'])).toEqual(['mcp__computer-use__double_click'])
  expect(names('mouse-click', ['--xy=1,2', '--count', '3'])).toEqual(['mcp__computer-use__triple_click'])
})

test('help, malformed input and new-only commands do not invent old operations', () => {
  expect(names('screenshot', ['--help'])).toEqual([])
  expect(names('batch', ['invalid-json'])).toEqual([])
  expect(names('batch', [JSON.stringify([{ command: 'batch' }])])).toEqual([])
  expect(names('list-notifications')).toEqual([])
  expect(computerUseHookAliases('mcp__other__desktop', { command: 'type' })).toEqual([])
})

test('native batch object fields determine click aliases, with stable dedup', () => {
  expect(names('batch', [JSON.stringify([
    { command: 'mouse-click', args: { button: 'right' } },
    { command: 'press', args: { key: 'enter' } },
    { command: 'press', args: { key: 'escape' } },
  ])])).toEqual(['mcp__computer-use__computer_batch', 'mcp__computer-use__right_click', 'mcp__computer-use__key'])
})
