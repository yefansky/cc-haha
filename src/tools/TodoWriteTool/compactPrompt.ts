import { createHash } from 'node:crypto'

// Pin the source text: future prompt edits must be reviewed before examples
// can be removed, so an unfamiliar prompt always falls back to the original.
const REVIEWED_PROMPT_SHA256 = 'a973f0bb257fc19d2a303adf8172323ac3da6dc4da051466f53af0daa18a36a0'
const EXAMPLES_START = '## Examples of When to Use the Todo List'
const RULES_START = '## Task States and Management'

export function compactTodoPrompt(prompt: string): string {
  if (createHash('sha256').update(prompt).digest('hex') !== REVIEWED_PROMPT_SHA256) return prompt
  const start = prompt.indexOf(EXAMPLES_START)
  const end = prompt.indexOf(RULES_START)
  if (start < 0 || end <= start) return prompt
  return prompt.slice(0, start) + prompt.slice(end)
}
