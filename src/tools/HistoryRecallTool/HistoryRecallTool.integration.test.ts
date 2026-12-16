import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { getSessionId, getSessionProjectDir, isSessionPersistenceDisabled, setSessionPersistenceDisabled, switchSession } from '../../bootstrap/state.js'
import { getAgentTranscriptPath, getTranscriptPath } from '../../utils/sessionStorage.js'
import { HistoryRecallTool } from './HistoryRecallTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { getCompactUserSummaryMessage } from '../../services/compact/prompt.js'

test('actual tool uses active file, respects Read deny, disabled persistence and child isolation', async()=>{
  const dir = await mkdtemp(join(tmpdir(), 'history-recall-'))
  const session = getSessionId()
  const previous = getSessionProjectDir()
  const disabled = isSessionPersistenceDisabled()
  try {
    switchSession(randomUUID() as typeof session,dir)
    setSessionPersistenceDisabled(false)
    const permissions = {
      ...getEmptyToolPermissionContext(),
      additionalWorkingDirectories: new Map([[dir,{path:dir,source:'session'}]]),
    }
    const ctx = {
      options:{tools:[FileReadTool]},
      abortController:new AbortController(),
      messages:[{uuid:'anchor'}],
      getAppState:()=>({toolPermissionContext:permissions}),
    } as unknown as ToolUseContext
    const call = async()=> (await HistoryRecallTool.call({turn:1},ctx,async()=>{throw new Error('unexpected')},null as never)).data
    const row = {sessionId:getSessionId(),uuid:'anchor',parentUuid:null,type:'user',message:{content:'main excerpt'}}
    expect(dirname(getTranscriptPath())).toBe(dir)
    await writeFile(getTranscriptPath(),JSON.stringify(row))
    expect(await call()).toContain('main excerpt')
    await writeFile(getTranscriptPath(), JSON.stringify(row) + '\n{broken')
    expect(await call()).toContain('History unavailable')
    await writeFile(getTranscriptPath(), JSON.stringify(row))
    permissions.alwaysDenyRules = {session:['Read']}
    expect(await call()).not.toContain('main excerpt')
    permissions.alwaysDenyRules = {}
    ctx.agentId = 'child' as ToolUseContext['agentId']
    expect(await call()).not.toContain('main excerpt')
    const child = getAgentTranscriptPath(ctx.agentId!)
    expect(child.startsWith(dir)).toBe(true)
    await mkdir(dirname(child),{recursive:true})
    await writeFile(child,JSON.stringify({...row,agentId:'child',isSidechain:true,message:{content:'child excerpt'}}))
    expect(await call()).toContain('child excerpt')
    setSessionPersistenceDisabled(true)
    expect(await call()).not.toContain('child excerpt')
    const summary = getCompactUserSummaryMessage('summary',false,child)
    expect(summary).toContain('HistoryRecall')
    expect(summary).not.toContain(dir)
  } finally {
    switchSession(session,previous)
    setSessionPersistenceDisabled(disabled)
    await rm(dir,{recursive:true,force:true})
  }
})
