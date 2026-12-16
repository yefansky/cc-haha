import { expect, test } from 'bun:test'
import { recall, schema } from './recall.js'

function line(uuid: string, parentUuid: string | null, content: unknown, extra = {}) {
  return JSON.stringify({ sessionId: 's', type: 'user', isSidechain: false, uuid, parentUuid, message: { content }, ...extra })
}
const raw = [
  line('a', null, 'original line'),
  line('bad', 'a', 'abandoned branch'),
  line('b', 'a', [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'visible' },
    { type: 'tool_use', name: 'Read', id: 't', input: {file_path: '/source'} }], {type: 'assistant'}),
  line('c','b', [{ type:'tool_result',tool_use_id:'t',content:'result excerpt<system-reminder>secret</system-reminder>' }]),
  line('d',null,'system secret',{type:'system',subtype:'compact_boundary', logicalParentUuid:'c'}),
  line('e','d','summary secret',{isCompactSummary:true}),
  line('f','e','password=hunter2'),
  line('g','f','secret',{isMeta:true}),
  line('h','g','current'),
  line('i','h','later'),
].join('\n')

const current = { sessionId:'s', anchors:['h'], canRead:(path:string)=>path==='/source' }
test('logical compact parent, source, active branch and cutoff',()=>{
  const result = recall(raw,{turn:1},current)
  expect(result).toContain('original line')
  expect(result).toContain('visible')
  expect(result).toContain('result excerpt')
  expect(result).toContain('"uuid":"a"')
  for(const term of ['secret','hunter2','abandoned','later']) expect(recall(raw,{keyword:term},current)).not.toContain(term)
})
test('recheck Read access before recalling tool results',()=>{
  expect(recall(raw,{toolUseId:'t'},current)).toContain('result excerpt')
  expect(recall(raw,{toolUseId:'t'},{...current,canRead:()=>false})).not.toContain('result excerpt')
})
test('agent chain cannot cross to parent or another session',()=>{
  const child = raw+'\n'+line('child',null,'child only',{agentId:'agent',isSidechain:true})
  expect(recall(child,{turn:1},{...current,agentId:'agent',anchors:['child']})).toContain('child only')
  expect(recall(child,{turn:1},{...current,agentId:'agent',anchors:['h']})).not.toContain('original')
  expect(recall(child,{turn:1},{...current,sessionId:'other'})).not.toContain('original')
})
test('no arbitrary paths, empty search, or agent parameter',()=>{
  for (const input of [{},{keyword:' '},{turn:1,path:'x'},{agentId:'a',turn:1}]) expect(schema.safeParse(input).success).toBe(false)
})
test('bounded and expandable excerpts',()=>{
  const long = line('h',null,'x '.repeat(5500)+'end')
  expect(recall(long,{turn:1},current).length).toBeLessThan(8000)
  expect(recall(long,{turn:1,offset:11000},current)).toContain('end')
})

test('missing ancestors, cycles and non-Read results fail closed',()=>{
  expect(recall(raw.replaceAll('"parentUuid":"a"','"parentUuid":"missing"'),{turn:1},current)).not.toContain('visible')
  expect(recall(line('h','h','loop'),{turn:1},current)).not.toContain('loop')
  expect(recall(raw.replace('"name":"Read"','"name":"HistoryRecall"'),{toolUseId:'t'},current)).not.toContain('result excerpt')
})
