import { beforeEach, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { asSessionId } from '../../types/ids.js'
import { getSessionId, switchSession } from '../../bootstrap/state.js'
import { checkComputerUseLock, getComputerUseLockOwnerId, releaseComputerUseLock, tryAcquireComputerUseLock } from './computerUseLock.js'
let ownRoot:string;let originalConfig:string|undefined;let originalSession:ReturnType<typeof getSessionId>
beforeEach(async()=>{originalConfig=process.env.CLAUDE_CONFIG_DIR;originalSession=getSessionId();ownRoot=await mkdtemp(join(tmpdir(),'cu-lock-owner-'));process.env.CLAUDE_CONFIG_DIR=ownRoot})
afterEach(async()=>{await releaseComputerUseLock();switchSession(originalSession);if(originalConfig===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=originalConfig;await rm(ownRoot,{recursive:true,force:true})})
describe('legacy lock owner compatibility',()=>{
 test('keeps the old JSON shape while preventing same logical ID from matching an old host reentry check',async()=>{
  expect(await tryAcquireComputerUseLock()).toEqual({kind:'acquired',fresh:true})
  const stored=JSON.parse(await readFile(join(ownRoot,'computer-use.lock'),'utf8'))
  expect(Object.keys(stored).sort()).toEqual(['acquiredAt','pid','sessionId'])
  expect(stored.pid).toBe(process.pid)
  expect(stored.sessionId).toBe(getComputerUseLockOwnerId())
  expect(stored.sessionId===getSessionId()).toBe(false)
  expect(await checkComputerUseLock()).toEqual({kind:'held_by_self'})
  expect(await tryAcquireComputerUseLock()).toEqual({kind:'acquired',fresh:false})
 })
 test('late cleanup for a different logical session cannot release the current owner',async()=>{
  const oldSession=getSessionId();await tryAcquireComputerUseLock()
  switchSession(asSessionId('cu-lock-new-session'))
  expect(await releaseComputerUseLock()).toBe(false)
  expect(await releaseComputerUseLock(oldSession)).toBe(true)
  await tryAcquireComputerUseLock()
  const before=await readFile(join(ownRoot,'computer-use.lock'),'utf8')
  expect(await releaseComputerUseLock(oldSession)).toBe(false)
  expect(await readFile(join(ownRoot,'computer-use.lock'),'utf8')).toBe(before)
 })
})