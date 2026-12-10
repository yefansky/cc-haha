'use strict'
const native = require('node:fs')
const path = require('node:path')
let allowedRoot = null
let deadline = Infinity
let remaining = Infinity
let cache = new Map()

function checkBudget() {
  if (--remaining < 0 || Date.now() > deadline) {
    const error = new Error("项目大脑搜索范围较大，已达到时间或文件数量上限")
    error.code = "BRAIN_LIMIT"
    throw error
  }
}

function allowed(file) {
  checkBudget()
  if (!allowedRoot || typeof file !== 'string') return false
  const key = path.resolve(file).toLowerCase()
  if (cache.has(key)) return cache.get(key)
  try {
    const actual = native.realpathSync.native(file)
    const relative = path.relative(allowedRoot, actual)
    const result = relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    cache.set(key, result)
    return result
  } catch { cache.set(key, false); return false }
}
function assertAllowed(file) {
  if (!allowed(file)) {
    const error = new Error('Path is outside the workspace or missing')
    error.code = 'ENOENT'
    throw error
  }
}
const realpath = (file, ...rest) => { assertAllowed(file); return native.realpathSync(file, ...rest) }
realpath.native = (file, ...rest) => { assertAllowed(file); return native.realpathSync.native(file, ...rest) }
const fs = {
  existsSync: (file) => allowed(file),
  realpathSync: realpath,
  readFileSync: (file, ...rest) => { assertAllowed(file); return native.readFileSync(file, ...rest) },
  readdirSync: (file, ...rest) => { assertAllowed(file); return native.readdirSync(file, ...rest) },
  statSync: (file, ...rest) => { assertAllowed(file); return native.statSync(file, ...rest) },
}
function withRoot(root, callback, options = {}) {
  const previous = { root: allowedRoot, deadline, remaining, cache }
  try {
    allowedRoot = typeof root === 'string' ? native.realpathSync.native(root) : null
    cache = new Map()
    deadline = Date.now() + (options.timeoutMs ?? 2500)
    remaining = options.maxOperations ?? 20000
    return callback()
  } finally { allowedRoot = previous.root; deadline = previous.deadline; remaining = previous.remaining; cache = previous.cache }
}
module.exports = { fs, withRoot }
