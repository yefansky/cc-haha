import { resolve } from 'node:path'
import { createUiaTestHost } from './uia-test-host.js'

const [fixture, log] = process.argv.slice(2)
if (!fixture || !log) throw new Error('Usage: bun smoke-uia-host.ts <fixture.exe> <fresh-receiver-log>')
const host = await createUiaTestHost({
  script: resolve(import.meta.dir, 'uia-test-host.ps1'), fixture, receiverLog: log,
  scenario: 'standard', signal: new AbortController().signal, expectedOutput: '',
})
try {
  const result = await host.observe()
  if (result.kind !== 'observed') throw new Error('Observation failed')
  const snapshot = result.observation.snapshot as { tree: { children?: Array<{ name?: string; children?: Array<{ role?: string; name?: string; ref_id?: string }> }> } }
  const file = snapshot.tree.children?.find(node => node.name === '文件菜单')?.children?.find(node => node.name === '文件')
  if (!file?.ref_id) throw new Error('Owned file target missing')
  const target = { id: 'file', role: 'button', name: '文件', ref: file.ref_id, observationId: result.observation.observationId }
  if (!host.permitTarget(target) || await host.assessTarget(target) !== 'actionable') throw new Error('Owned file target is not actionable')
  const delivered = await host.guardedCall({ name: 'computer_batch', nodeIds: ['file'], args: {
    observation_id: target.observationId, steps: [{ action: 'click', target: { kind: 'ref', observation_id: target.observationId, ref: target.ref } }],
  } })
  if (delivered.kind !== 'allowed' || (delivered.result as { ok?: boolean }).ok !== true) throw new Error('Test host did not deliver')
  const after = await host.observe()
  if (after.kind !== 'observed') throw new Error('Post-action observation failed')
  console.log('Test UIA host: owned observation, live assessment, one bounded dispatch, re-observation passed')
} finally { await host.close() }
