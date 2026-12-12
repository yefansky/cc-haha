import { describe, expect, test } from 'bun:test'
import { parseComputerUseConfigPatch } from '../../server/api/computer-use.js'
import { parseStoredComputerUseConfig, resolveStoredComputerUseConfig } from './preauthorizedConfig.js'

describe('explicit full desktop approval config compatibility', () => {
  test('legacy settings retain only their actual flags and do not imply full desktop access', () => {
    const legacy = resolveStoredComputerUseConfig(parseStoredComputerUseConfig({ grantFlags: { clipboardRead: true, clipboardWrite: true, systemKeyCombos: true } })!)
    expect(legacy.grantFlags.clipboardRead).toBe(true)
    expect(legacy.grantFlags.systemKeyCombos).toBe(true)
    expect(legacy.grantFlags.globalDesktop === true).toBe(false)
  })
  test('API and stored config accept an explicit grant or revocation and reject ambiguous types', () => {
    for (const value of [true, false]) {
      expect(parseComputerUseConfigPatch({ grantFlags: { globalDesktop: value } })?.grantFlags?.globalDesktop).toBe(value)
      expect(parseStoredComputerUseConfig({ grantFlags: { globalDesktop: value } })?.grantFlags?.globalDesktop).toBe(value)
    }
    for (const value of ['true', 1, null, {}]) {
      expect(parseComputerUseConfigPatch({ grantFlags: { globalDesktop: value } })).toBeNull()
      expect(parseStoredComputerUseConfig({ grantFlags: { globalDesktop: value } })).toBeNull()
    }
  })
})