import path from 'node:path'
import { z } from 'zod'
import { parsePlanJson } from '../parse.js'
import { readSourceFile, writeExclusive } from '../library/io.js'
import { inspectToolbar, relocateRelative } from './toolbar.js'
import type { Pixels } from './candidates.js'

const logicalId = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
const signature = z.string().regex(/^[01]{16}$/)
const contextSchema = z.object({ app: logicalId, version: logicalId, layout: logicalId, panel: logicalId, semantic: logicalId }).strict()
const descriptorSchema = z.object({ version: z.literal(1), signature, aspect: z.number().finite().min(0.05).max(20),
  position: z.object({ x: z.number().finite().min(0).max(1), y: z.number().finite().min(0).max(1) }).strict(),
  anchor: z.object({ signature, relation: z.enum(['left', 'right', 'above', 'below']) }).strict().optional(),
}).strict()
export const visualHintSchema = z.object({ formatVersion: z.literal(1), kind: z.literal('visual-position-hint'), context: contextSchema, descriptor: descriptorSchema,
  matching: z.object({ maxPositionDelta: z.number().finite().min(0).max(1), allowWrap: z.boolean() }).strict(),
}).strict().refine(value => !value.matching.allowWrap || !!value.descriptor.anchor, 'Wrap requires a stable anchor')
export type VisualHint = z.infer<typeof visualHintSchema>
export type VisualHintContext = z.infer<typeof contextSchema>

/** Trusted user-selected destination only; existing files are never overwritten. */
export async function exportVisualHint(destination: string, value: VisualHint): Promise<{ bytes: number }> {
  const hint = visualHintSchema.parse(value)
  const bytes = Buffer.from(JSON.stringify(hint, null, 2) + '\n', 'utf8')
  if (bytes.length > 4096) throw new Error('Hint exceeds byte limit')
  await writeExclusive(destination, bytes)
  return { bytes: bytes.length }
}

/** Trusted user-selected source only; JSON is bounded and duplicate keys are rejected. */
export async function importVisualHint(filePath: string): Promise<VisualHint> {
  const absolute = path.resolve(filePath)
  const bytes = await readSourceFile(path.dirname(absolute), path.basename(absolute))
  if (bytes.length > 4096) throw new Error('Hint exceeds byte limit')
  return visualHintSchema.parse(parsePlanJson(bytes))
}

/** Returns a current-image candidate only. It never grants authority or sends input. */
export function locateVisualHint(input: unknown, current: VisualHintContext, image: Pixels, visible: 'confirmed' | 'unknown') {
  const hint = visualHintSchema.safeParse(input), context = contextSchema.safeParse(current)
  if (!hint.success || !context.success) return { kind: 'unknown' as const, reason: 'invalid_hint_or_context' }
  if (Object.keys(context.data).some(key => context.data[key as keyof VisualHintContext] !== hint.data.context[key as keyof VisualHintContext])) return { kind: 'unknown' as const, reason: 'context_mismatch' }
  if (visible !== 'confirmed') return { kind: 'unknown' as const, reason: 'visibility_unknown' }
  const observed = inspectToolbar(image)
  if (observed.kind !== 'observed') return observed
  const result = relocateRelative(observed.candidates, hint.data.descriptor, { visible, ...hint.data.matching })
  return result.kind === 'candidate' ? { ...result, authority: 'hint_only' as const } : result
}
