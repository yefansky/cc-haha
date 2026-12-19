import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runPlan } from '../../src/utils/computerUse/recipes/runtime.js'

import { makeFixture } from './offline-fixture.js'

const recipePath=resolve(import.meta.dir,'../../src/utils/computerUse/recipes/examples/bench-preview-a.v1.json')
const original=JSON.parse(readFileSync(recipePath,'utf8'))
const boardB=JSON.parse(readFileSync(resolve(import.meta.dir,'../../src/utils/computerUse/recipes/examples/bench-preview-b.v1.json'),'utf8'))
const standardExpected = ['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍','预览','图像信息']

describe('runPlan with external JSON and independent offline receiver', () => {
  for (const scenario of ['standard','skip','slow','narrow'] as const) test(scenario, async () => {
    const f=makeFixture(scenario)
    const report=await runPlan(structuredClone(original),{board:'画板 A',scale:'2 倍'},f.host)
    expect(report.reason).toBe('verified')
    expect(report.outcome).toBe('success')
    const expected=scenario==='skip'?['倍率','2 倍','预览','图像信息']
      : scenario==='narrow'?['文件','更多','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍','预览','图像信息'] : standardExpected
    expect(f.received).toEqual(expected)
    expect(f.counts().actions).toBe(scenario==='skip'?4:scenario==='narrow'?11:10)
    expect(f.counts().modelRequests).toBe(0)
    expect(f.counts().batches).toBe(f.counts().actions)
    console.log(JSON.stringify({scenario,...f.counts(),actionsPerBatch:1,environment:'offline_no_model'}))
  })
  test('board B, 3×', async () => {
    const f=makeFixture('board_b')
    const report=await runPlan(structuredClone(boardB),{board:'画板 B',scale:'3 倍'},f.host)
    expect(report.reason).toBe('verified')
    expect(report.outcome).toBe('success')
    expect(f.received).toEqual(['文件','导出子菜单','图片','PNG','范围','画板 B','倍率','3 倍','预览','图像信息'])
    expect(f.counts()).toMatchObject({actions:10,batches:10,modelRequests:0})
    console.log(JSON.stringify({scenario:'board_b',...f.counts(),actionsPerBatch:1,environment:'offline_no_model'}))
  })
})
