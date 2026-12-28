const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { find_jump_target } = require('./find_brain_jump_target.cjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-adapter-'))
try {
  const brain = path.join(root, '项目大脑')
  const user = path.join(brain, '用户', 'tester')
  const taskA = path.join(user, '办公区', '日常任务', 'task A')
  const taskB = path.join(user, '办公区', '项目', '示例', '子任务', 'task B')
  for (const task of [taskA, taskB]) {
    fs.mkdirSync(task, { recursive: true })
    fs.writeFileSync(path.join(task, 'task.json'), '{}')
  }
  fs.mkdirSync(path.join(brain, '启动区'))
  fs.writeFileSync(path.join(brain, '启动区', '启动.md'), '')
  fs.writeFileSync(path.join(root, 'work_state.json'), JSON.stringify({ author: 'tester' }))
  const request = { workspace_folder_list: [root], jump_kind: 'current_task', cc_haha_evidence: { prompt_paths: [taskA], changed_paths: [taskB] } }
  assert.equal(find_jump_target(request).target_path, taskA, '会话消息明确指定的任务优先')
  const obsolete = path.join(user, 'tasks', 'old')
  fs.mkdirSync(obsolete, { recursive: true })
  fs.writeFileSync(path.join(obsolete, 'task.json'), '{}')
  request.cc_haha_evidence.prompt_paths = [obsolete]
  assert.equal(find_jump_target(request).target_path, taskB, '旧目录不能抢占项目子任务')
  request.cc_haha_evidence.prompt_paths = []
  assert.equal(find_jump_target(request).target_path, taskB, '无明确任务时使用本会话修改文件')
  request.cc_haha_evidence.changed_paths = []
  assert.equal(find_jump_target(request).target_path, null, '无证据时不猜测其他会话')
  console.log('cc-haha 会话任务匹配通过')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
