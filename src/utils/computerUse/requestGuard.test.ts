import { beforeEach, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { getComputerUseConfigPath } from './preauthorizedConfig.js'
import { assertComputerUseRequestActive, withComputerUseRequest } from './requestGuard.js'

let path: string
let ownRoot: string
let originalConfigDirectory: string | undefined
beforeEach(async () => {
  originalConfigDirectory = process.env.CLAUDE_CONFIG_DIR
  ownRoot = await mkdtemp(join(tmpdir(), 'cu-request-guard-'))
  process.env.CLAUDE_CONFIG_DIR = ownRoot
  path = getComputerUseConfigPath()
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
