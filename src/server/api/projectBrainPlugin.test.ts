import { afterEach, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleProjectBrainPlugin } from './projectBrainPlugin'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }) })
async function write(file: string, content = '') { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content) }

for (const edition of ['classic', 'remastered'] as const) {
  test(`${edition}: eight navigation actions`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-api-')); roots.push(root)
    const brain = path.join(root, '项目大脑')
    const user = path.join(brain, '用户', edition === 'classic' ? 'tester' : '测试者')
    const tasks = path.join(user, ...(edition === 'classic' ? ['tasks'] : ['办公区', '日常任务']))
    const task = path.join(tasks, 'task with spaces')
    const inbox = path.join(user, ...(edition === 'classic' ? ['收件'] : ['办公区', '信箱']))
    const agents = path.join(brain, edition === 'classic' ? '项目专家' : '项目智能体')
    const meetings = path.join(brain, ...(edition === 'classic' ? ['docs', 'meeting'] : ['会议区']))
    const minutes = path.join(meetings, ...(edition === 'classic' ? [] : ['会议纪要']), '2026-12-01_测试.md')
    await write(path.join(brain, ...(edition === 'classic' ? ['启动.md'] : ['启动区', '启动.md'])))
    await write(path.join(root, 'work_state.json'), JSON.stringify({ author: 'tester' }))
    if (edition === 'remastered') await write(path.join(brain, '用户', '用户关系网络', '用户身份表.json'), JSON.stringify({ users: [{ folder_name: '测试者', svn_author_aliases: ['tester'] }] }))
    await write(path.join(task, 'task.json'), '{}'); await fs.mkdir(inbox, { recursive: true }); await fs.mkdir(agents, { recursive: true }); await write(minutes, 'minutes')
    const expected = { personal: user, tasks, latest_task: task, current_task: task, meetings, latest_meeting: minutes, inbox, agents }
    for (const [kind, destination] of Object.entries(expected)) {
      const req = new Request('http://localhost', { method: 'POST', body: JSON.stringify({ action: 'jump', kind, messages: [`打开 "${task}"`], changedPaths: [] }) })
      const response = await handleProjectBrainPlugin(req, root)
      const body = await response.json()
      expect({ status: response.status, path: body.target_path, message: body.message }).toEqual({ status: 200, path: destination, message: '' })
    }
    const query = new Request('http://localhost', { method: 'POST', body: JSON.stringify({ action: 'search', query: 'task spaces', types: ['task'], scope: 'mine', match: 'title' }) })
    const searchResult = await (await handleProjectBrainPlugin(query, root)).json()
    expect(searchResult.hit_list.map((item: { target_path: string }) => item.target_path)).toContain(task)
    const excluded = new Request('http://localhost', { method: 'POST', body: JSON.stringify({ action: 'search', query: 'task -spaces', types: ['task'], scope: 'mine', match: 'title' }) })
    expect((await (await handleProjectBrainPlugin(excluded, root)).json()).hit_list).toHaveLength(0)
  })
}

test('rejects invalid actions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-api-')); roots.push(root)
  await write(path.join(root, '项目大脑', '启动.md'))
  const invalid = await handleProjectBrainPlugin(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ action: 'jump', kind: 'bogus' }) }), root)
  expect(invalid.status).toBe(400)
})

test('does not traverse a task junction outside the session workspace', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-scope-')); roots.push(root)
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-outside-')); roots.push(outside)
  const brain = path.join(root, '项目大脑'); const tasks = path.join(brain, '用户', 'tester', 'tasks')
  await write(path.join(brain, '启动.md')); await write(path.join(root, 'work_state.json'), JSON.stringify({ author: 'tester' }))
  await fs.mkdir(tasks, { recursive: true }); await write(path.join(outside, 'task.json'), '{}')
  await fs.symlink(outside, path.join(tasks, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const req = new Request('http://localhost', { method: 'POST', body: JSON.stringify({ action: 'jump', kind: 'latest_task' }) })
  const result = await (await handleProjectBrainPlugin(req, root)).json()
  expect(result.target_path).toBeNull()
})
