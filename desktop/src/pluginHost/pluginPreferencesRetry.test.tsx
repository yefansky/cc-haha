import { expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import { initializeUIPluginPreferences, setUIPluginEnabled } from './NavigatorPluginSlot'
import type { UIPlugin } from './registry'
const mocks = vi.hoisted(() => ({ put: vi.fn() }))
vi.mock('@/api/client', () => ({ api: { put: mocks.put }, getApiContextRevision: () => 7 }))

it('retries initialization after a temporary outage before saving a later toggle', async () => {
  mocks.put.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ uiPlugins: {} }).mockResolvedValueOnce({ uiPlugins: { 'retry-test': false } })
  initializeUIPluginPreferences()
  await waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(1))
  const plugin: UIPlugin = { id: 'retry-test', name: 'Retry', defaultEnabled: true, contributions: [] }
  setUIPluginEnabled(plugin, false)
  await waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(3))
  expect(mocks.put.mock.calls[1]?.[1]).toMatchObject({ action: 'initialize', legacy: { 'retry-test': false } })
  expect(mocks.put.mock.calls[2]?.[1]).toEqual({ id: 'retry-test', enabled: false })
  localStorage.clear()
})
