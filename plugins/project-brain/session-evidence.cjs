const scoped = require('./scoped-fs.cjs')
const fs = scoped.fs
const path = require('node:path')

/** Extract existing paths from session text, retaining spaces inside paths. */
function extractSessionPaths(messages, root) {
  const found = []
  const seen = new Set()
  for (const message of messages.slice(-30).reverse()) {
    for (const line of message.slice(0, 65536).split(/[\r\n]/)) {
      const start = line.search(/(?:[a-zA-Z]:[\\/]|(?:^|\s)\/|项目大脑[\\/])/)
      if (start < 0) continue
      let candidate = line.slice(start).trimStart().split(/["'`<>|，。；！？“”‘’]/, 1)[0].trim()
      for (let n = 0; n < 32 && candidate; n++) {
        const resolved = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(root, candidate)
        const relative = path.relative(root, resolved)
        const inRoot = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        let parent = path.dirname(resolved)
        let belongsToTask = false
        for (let depth = 0; inRoot && depth < 16 && parent !== root && parent !== path.dirname(parent); depth++) {
          if (fs.existsSync(path.join(parent, 'task.json'))) { belongsToTask = true; break }
          parent = path.dirname(parent)
        }
        if (inRoot && (fs.existsSync(resolved) || belongsToTask)) {
          const key = resolved.toLowerCase()
          if (!seen.has(key)) { seen.add(key); found.push(resolved) }
          break
        }
        const next = candidate.replace(/\s+\S+\s*$/, '').trim()
        if (next === candidate) break
        candidate = next
      }
      if (found.length >= 200) return found
    }
  }
  return found
}
module.exports = { extractSessionPaths: (messages, root) => scoped.withRoot(root, () => extractSessionPaths(messages, root)) }
