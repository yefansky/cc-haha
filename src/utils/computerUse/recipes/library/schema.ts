import { z } from 'zod'

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
const text = z.string().min(1).max(256)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const revision = z.number().int().positive().max(1000000)
export const entrySchema = z.object({
  kind: z.enum(['plan', 'experience']), id, revision, digest,
  app: text, intent: text, title: text, layout: text.optional(),
  path: z.string().min(1).max(512),
}).strict()
export const manifestSchema = z.object({ formatVersion: z.literal(1), source: id, entries: z.array(entrySchema).max(256) }).strict()
export const selectionSchema = z.object({ source: id, id, revision, digest }).strict()
const copySchema = entrySchema.extend({ source: z.literal('local'), object: digest }).strict()
const repairVariantSchema = entrySchema.extend({ source: z.literal('repair'), object: digest }).strict()
export const repairMemorySchema = z.object({ id, app: id, intent: id, layout: id, version: id, baseDigest: digest,
  status: z.enum(['verified', 'failed', 'disabled', 'quarantined']), variant: selectionSchema.optional(),
  relation: z.array(z.object({ parentContractId: id, contractId: id }).strict()).max(16),
  reason: z.enum(['confirmed', 'no_path', 'unverified', 'unsafe', 'cancelled']).optional(),
}).strict().refine(item => item.status !== 'verified' || (['local', 'repair'].includes(item.variant?.source ?? '') && item.reason === 'confirmed'), 'Verified repair needs a confirmed local variant')
export const practiceScopeSchema = z.object({ app: id, intent: id, layout: id, version: id, planDigest: digest }).strict()
export const practiceLessonSchema = z.object({ scope: practiceScopeSchema, planId: id,
  terminal: z.enum(['verified', 'failed', 'unconfirmed']),
  events: z.array(z.object({ nodeId: id, targetId: id.optional(), parentId: id.optional(), expectedNextId: id.optional(), observedNextId: id.optional(),
    kind: z.enum(['action', 'branch']), result: z.enum(['verified', 'not_sent', 'unknown', 'unverified', 'contradicted', 'true', 'false']) }).strict()).max(128),
}).strict()
export const practiceFailureSchema = z.object({ scope: practiceScopeSchema, planId: id, nodeId: id, reason: z.literal('target_missing'), count: z.number().int().min(1).max(1000000) }).strict()
export const indexSchema = z.object({
  formatVersion: z.literal(1), generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sources: z.array(z.object({ id, directory: z.string().min(1).max(2048) }).strict()).max(64),
  copies: z.array(copySchema).max(256),
  repairVariants: z.array(repairVariantSchema).max(256).default([]),
  restrictedDigests: z.array(digest).max(512).default([]),
  repairs: z.array(repairMemorySchema).max(256).default([]),
  practiceLessons: z.array(practiceLessonSchema).max(256).default([]),
  practiceFailures: z.array(practiceFailureSchema).max(256).default([]),
  practiceEnabled: z.boolean().default(false),
  selected: selectionSchema.optional(), previous: selectionSchema.optional(),
}).strict()
export const importPreviewSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), formatVersion: z.literal(1), kind: z.enum(['plan', 'experience']), id, revision, digest, bytes: z.number().int().positive().max(262144), app: text, intent: text, title: text, layout: text.optional(), suspiciousPaths: z.array(z.string().max(512)).max(100), scanIsComplete: z.boolean() }).strict(),
  z.object({ status: z.literal('unknown'), reason: z.enum(['invalid_input', 'source_changed', 'unsupported_version', 'unsafe_path']) }).strict(),
])
export type ImportPreview = z.infer<typeof importPreviewSchema>
export const deltaSchema = z.object({
  formatVersion: z.literal(1), kind: z.literal('delta'), base: selectionSchema,
  target: z.object({ id, revision, digest, structuralDigest: digest }).strict(),
  changes: z.array(z.discriminatedUnion('op', [
    z.object({ op: z.literal('add'), path: z.array(z.string().min(1).max(256)).min(1).max(32), after: z.unknown() }).strict(),
    z.object({ op: z.literal('remove'), path: z.array(z.string().min(1).max(256)).min(1).max(32), before: z.unknown() }).strict(),
    z.object({ op: z.literal('replace'), path: z.array(z.string().min(1).max(256)).min(1).max(32), before: z.unknown(), after: z.unknown() }).strict(),
  ])).max(1024),
}).strict()
export type LibraryEntry = z.infer<typeof entrySchema>
export type LibraryManifest = z.infer<typeof manifestSchema>
export type Selection = z.infer<typeof selectionSchema>
export type LibraryIndex = z.infer<typeof indexSchema>
export type Delta = z.infer<typeof deltaSchema>
export type RepairMemory = z.infer<typeof repairMemorySchema>
export type PracticeScope = z.infer<typeof practiceScopeSchema>
export type PracticeLesson = z.infer<typeof practiceLessonSchema>

export type PracticeFailure = z.infer<typeof practiceFailureSchema>
