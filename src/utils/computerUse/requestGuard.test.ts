import { beforeEach, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { getComputerUseConfigPath } from './preauthorizedConfig.js'
import { assertComputerUseRequestActive, withComputerUseRequest, recordLegacyWindowsForeground,
  recordLegacyWindowsHit, legacyWindowsInputContext } from './requestGuard.js'

let path: string
let ownRoot: string
let originalConfigDirectory: string | undefined
beforeEach(async () => {
  originalConfigDirectory = process.env.CLAUDE_CONFIG_DIR
  ownRoot = await mkdtemp(join(tmpdir(), 'cu-request-guard-'))
  process.env.CLAUDE_CONFIG_DIR = ownRoot
  path = getComputerUseConfigPath()
})

describe('Windows legacy input identity belongs to the authorization call', () => {
  const identity = { pid: 123, rootHwnd: '456', executable: 'G:\\fixture.exe', processCreated: '1796920000.25' }
  test('same turn signal and nested calls cannot borrow another call snapshot', async () => {
    const guard = { signal: new AbortController().signal, isCurrent: () => true }
    await withComputerUseRequest(guard, async () => {
      recordLegacyWindowsForeground(identity)
      recordLegacyWindowsHit(4, 5, identity)
      const outer = legacyWindowsInputContext()
      withComputerUseRequest(guard, () => expect(legacyWindowsInputContext()).toBe('null'))
      await Promise.resolve()
      expect(legacyWindowsInputContext()).toBe(outer)
      recordLegacyWindowsForeground(null)
      expect(JSON.parse(legacyWindowsInputContext())).toEqual({ foreground: null, hits: [] })
    })
    withComputerUseRequest(guard, () => expect(legacyWindowsInputContext()).toBe('null'))
    expect(legacyWindowsInputContext()).toBe('null')
  })
  test('interleaved calls preserve independent copied identity and hit targets', async () => {
    const guard = () => ({ signal: new AbortController().signal, isCurrent: () => true })
    let resume!: () => void
    const pause = new Promise<void>(resolve => { resume = resolve })
    const first = withComputerUseRequest(guard(), async () => {
      const observed = { ...identity }
      recordLegacyWindowsForeground(observed)
      recordLegacyWindowsHit(4, 5, identity)
      observed.pid = 999
      await pause
      expect(JSON.parse(legacyWindowsInputContext())).toEqual({ foreground: identity, hits: [{ x: 4, y: 5, identity }] })
    })
    withComputerUseRequest(guard(), () => {
      recordLegacyWindowsForeground({ ...identity, pid: 987 })
      recordLegacyWindowsHit(4, 5, null)
      expect(JSON.parse(legacyWindowsInputContext()).foreground.pid).toBe(987)
      recordLegacyWindowsForeground(identity)
      expect(JSON.parse(legacyWindowsInputContext()).hits).toEqual([])
    })
    resume()
    await first
  })
})
afterEach(async () => {
  if (originalConfigDirectory === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDirectory
  await rm(ownRoot, { recursive: true, force: true })
})
async function save(enabled: boolean) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ enabled }))
}
describe('legacy final dispatch revocation checks',()=>{
 test('settings disabled during asynchronous preparation prevents final delivery',async()=>{
  await save(true);const controller=new AbortController();let proceed!:()=>void;const wait=new Promise<void>(r=>proceed=r);let delivered=false
  const call=withComputerUseRequest({signal:controller.signal,isCurrent:()=>true},async()=>{assertComputerUseRequestActive();await wait;assertComputerUseRequestActive();delivered=true})
  await save(false);proceed();await expect(call).rejects.toThrow('disabled');expect(delivered).toBe(false)
 })
 test('cancelled, changed-session and isolated requests all reject before a helper starts',async()=>{
  await save(true)
  for(const kind of ['cancel','session','isolation']){const c=new AbortController();if(kind==='cancel')c.abort();expect(()=>withComputerUseRequest({signal:c.signal,isCurrent:()=>kind!=='session',isAvailable:()=>kind!=='isolation'},()=>assertComputerUseRequestActive())).toThrow()}
 })
 test('unscoped environment checks remain usable while action configuration is disabled',async()=>{await save(false);expect(assertComputerUseRequestActive()).toBeUndefined()})
})
