import { expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { initializeUIPluginPreferences, isUIPluginEnabled, setUIPluginEnabled } from './NavigatorPluginSlot'
import type { UIPlugin } from './registry'

const mocks = vi.hoisted(() => ({ put: vi.fn() }))
vi.mock('@/api/client', () => ({ api: { put: mocks.put }, getApiContextRevision: () => 1 }))

it('keeps a newer user toggle while initializing server preferences', async () => {
  let resolveInitialize!: (value: unknown) => void
  mocks.put.mockImplementationOnce(() => new Promise((resolve) => { resolveInitialize = resolve })).mockResolvedValue({ uiPlugins: { 'race-test': false } })
  const plugin: UIPlugin = { id: 'race-test', name: 'Race', defaultEnabled: true, contributions: [] }
  initializeUIPluginPreferences()
  await waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(1))
  act(() => setUIPluginEnabled(plugin, false))
  await act(async () => resolveInitialize({ uiPlugins: { 'race-test': true } }))
  await waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(2))
  expect(mocks.put.mock.calls[1]?.[1]).toEqual({ id: 'race-test', enabled: false })
  expect(isUIPluginEnabled(plugin)).toBe(false)
  localStorage.clear()
})
