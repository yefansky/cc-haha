import type { LogicalCall, PlanHost } from '../../src/utils/computerUse/recipes/runtime.js'

// Controlled simulation using the same PlanHost contract as uia-test-host.ts.
// The receiver owns the state and its event log; the plan receives only snapshots.
export function makeFixture(scenario: 'standard' | 'skip' | 'slow' | 'narrow' | 'board_b') {
  const controller = new AbortController(), received: string[] = []
  const names = ['文件','导出子菜单','图片','PNG','范围',scenario === 'board_b' ? '画板 B' : '当前画板 A',
    '倍率',scenario === 'board_b' ? '3 倍' : '2 倍','预览','图像信息']
  const groups = ['文件菜单','文件菜单','文件菜单','图片设置','图片设置','图片设置','导出倍率','导出倍率','预览信息','预览信息']
  let stage = scenario === 'skip' ? 6 : 0, tick = 0, serial = 0, batches = 0, format = scenario === 'skip' ? 'PNG' : '未选择', scale = '1 倍', previewAt = -1, chosenBoard='画板 A'
  let currentRef: Record<string,string> = {}, morePending = false
  const board = scenario === 'board_b' ? '画板 B' : '画板 A'
  const expected = scenario === 'board_b' ? '图像信息：画板 B；PNG；3 倍；2700 × 1800' : '图像信息：画板 A；PNG；2 倍；2400 × 1600'
  const status = () => previewAt < 0 ? '画板 A；旧预览 2400 × 1600' : tick < previewAt ? '预览正在生成；旧预览 2400 × 1600' : expected
  const host: PlanHost = {
    windowId: 'fixture', signal: controller.signal, now: () => tick, sleep: async ms => { tick += ms },
    async observe() {
      const sid = `s${++serial}`, mapped: Record<string,string> = {}, byGroup: Record<string, unknown[]> = {
        '文件菜单': [], '图片设置': [], '导出倍率': [], '预览信息': [], '画布缩放': [],
      }
      const rootButtons: unknown[] = []
      function add(group: string, name: string, id: string) {
        const ref = `@${sid}:e${Object.keys(mapped).length + 1}`; mapped[ref] = id
        const node={ role:'button', name, states:['enabled'], available_actions:['Click'], ref_id:ref, native_id:{kind:'test',value:id} }
        if(group==='root') rootButtons.push(node); else byGroup[group]!.push(node)
      }
      if (stage < names.length && !(stage === 9 && previewAt >= 0 && tick < previewAt)) {
        if (morePending) add('文件菜单','更多','more')
        else if (!(scenario==='board_b' && (stage===5 || stage===7))) add(groups[stage]!,names[stage]!,`step-${stage}`)
      }
      if(scenario==='board_b'){add('root','画板 B','step-5'); add('root','3 倍','step-7')}
      add('画布缩放','2 倍','decoy')
      currentRef=mapped
      const value = `当前设置：${chosenBoard}；格式 ${format}；倍率 ${scale}`
      const children: unknown[] = [
        {role:'textfield',value,native_id:{kind:'automation_id',value:'current-settings'}},
        {role:'textfield',value:status(),native_id:{kind:'automation_id',value:'preview-status'}},
        ...rootButtons,
        ...Object.entries(byGroup).map(([name, nodes]) => ({role:'group',name,children:nodes})),
      ]
      return { kind:'observed', observation:{observationId:`o${serial}`,windowId:'fixture',focus:'confirmed',scopeId:'synthetic-board-'+chosenBoard,snapshot:{window:{id:'fixture'},snapshot_id:sid,ref_count:Object.keys(mapped).length,complete:true,tree:{role:'window',name:'CU Bench - virtual canvas',children}}} }
    },
    permitTarget: target => currentRef[target.ref] !== undefined && currentRef[target.ref] !== 'decoy',
    assessTarget: async target => currentRef[target.ref] && currentRef[target.ref] !== 'decoy' ? 'actionable' : 'unknown',
    canBatch: () => false,
    async guardedCall(call: LogicalCall) {
      batches++
      const steps=(call.args as {steps:Array<{target:{ref:string}}>}).steps
      const receipts=[]
      for (const [index, step] of steps.entries()) {
        const id=currentRef[step.target.ref]
        if (id === 'more' && morePending) { received.push('更多'); morePending=false }
        else if (id === `step-${stage}`) {
          received.push(names[stage]!)
          if (stage===3) format='PNG'
          if (stage===5) chosenBoard=board
          if (stage===7) scale=scenario==='board_b'?'3 倍':'2 倍'
          if (stage===8) previewAt=tick+(scenario==='slow'?500:100)
          stage++
          if (scenario==='narrow' && stage===1) morePending=true
        } else return { kind:'stopped',reason:'wrong_receiver',delivery:'not_sent' }
        receipts.push({index,delivery:'delivered',effect:'not_verified'})
      }
      return {kind:'allowed',result:{ok:true,receipts}}
    },
    async verifyGoal(_observation, outputs) {
      return outputs.previewText===expected && status()===expected && received[received.length-1]==='图像信息' && !received.includes('立即导出文件')
    },
  }
  return {host,received,counts:()=>({observations:serial,batches,actions:received.length,modelRequests:0})}
}
