import { updateIndex } from '../io.js'

const root = process.argv[2]
if (!root) throw new Error('Explicit isolated root required')
await updateIndex(root, 1, async index => {
  process.stdout.write('LOCKED\n')
  setInterval(() => {}, 1000)
  await new Promise(() => {})
  return { next: index, value: null }
})
