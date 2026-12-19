import path from 'node:path'
import { getCcHahaDir } from '../../../envUtils.js'
import { parsePlanJson } from '../parse.js'
import { createPlanLibrary } from './index.js'
import { practiceScopeSchema, selectionSchema } from './schema.js'
import { readSourceFile } from './io.js'
import { createPracticeMemory } from './practice.js'

/** Local user CLI only. This module is not a model tool or an execution entry. */
export async function runLibraryCli(args: string[], root: string): Promise<{ exitCode: number; body: unknown }> {
  const [command, ...rest] = args
  const library = createPlanLibrary({ root })
  const practice = createPracticeMemory({ root: path.join(path.dirname(root), 'practice-memory') })
  const generation = (value: string | undefined) => {
    if (!value || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid expected generation')
    return Number(value)
  }
  const selection = (value: string) => selectionSchema.parse(parsePlanJson(Buffer.from(value)))
  const scope = (value: string) => practiceScopeSchema.parse(parsePlanJson(Buffer.from(value)))
  const document = async (file: string) => { const absolute = path.resolve(file); return parsePlanJson(await readSourceFile(path.dirname(absolute), path.basename(absolute))) }
  const exportOptions = (flags: string[]) => {
    if (new Set(flags).size !== flags.length || flags.some(flag => flag !== '--omit-source' && flag !== '--omit-experience')) throw new Error('Invalid export options')
    return { omitSource: flags.includes('--omit-source'), omitExperience: flags.includes('--omit-experience') }
  }
  try {
    let result: unknown
    if (command === 'list' && rest.length === 0) result = await library.listSummaries()
    else if (command === 'state' && rest.length === 0) result = await library.inspectState()
    else if (command === 'link' && rest.length === 2) result = await library.linkDirectory(rest[0]!, generation(rest[1]))
    else if (command === 'unlink' && rest.length === 2) { await library.unlinkDirectory(rest[0]!, generation(rest[1])); result = { unlinked: true, sourceDeleted: false } }
    else if (command === 'select' && rest.length === 2) result = await library.select(selection(rest[0]!), generation(rest[1]))
    else if (command === 'rollback' && rest.length === 1) result = await library.rollbackSelection(generation(rest[0]))
    else if (command === 'import' && rest.length === 3) result = await library.importFile(rest[0]!, rest[1]!, generation(rest[2]))
    else if (command === 'preview-import' && rest.length === 2) result = await library.previewImportFile(rest[0]!, rest[1]!)
    else if (command === 'import-copy' && rest.length === 2) result = await library.importCopy(selection(rest[0]!), generation(rest[1]))
    else if (command === 'repairs' && rest.length === 4) result = await library.listRepairs({ app: rest[0]!, intent: rest[1]!, layout: rest[2]!, version: rest[3]! })
    else if (command === 'disable-repair' && rest.length === 2) result = await library.setRepairStatus(rest[0]!, 'disabled', generation(rest[1]))
    else if (command === 'quarantine-repair' && rest.length === 2) result = await library.setRepairStatus(rest[0]!, 'quarantined', generation(rest[1]))
    else if (command === 'remove-repair' && rest.length === 2) result = await library.removeRepair(rest[0]!, generation(rest[1]))
    else if (command === 'preview-repair-export' && rest.length === 1) result = await library.previewRepairExport(rest[0]!)
    else if (command === 'export-repair' && rest.length === 2) result = await library.exportRepair(rest[0]!, rest[1]!)
    else if (command === 'practice-list' && rest.length === 1) result = await practice.query(scope(rest[0]!))
    else if (command === 'practice-clear' && rest.length === 2) result = await practice.clear(scope(rest[0]!), generation(rest[1]))
    else if (command === 'practice-enable' && rest.length === 1) result = await practice.setEnabled(true, generation(rest[0]))
    else if (command === 'practice-disable' && rest.length === 1) result = await practice.setEnabled(false, generation(rest[0]))
    else if (command === 'delete-copy' && rest.length === 2) { await library.deleteCopy(selection(rest[0]!), generation(rest[1])); result = { removedFromIndex: true, objectDeleted: false } }
    else if (command === 'remove-object' && rest.length === 2) result = await library.removeDetachedObject(rest[0]!, generation(rest[1]))
    else if (command === 'preview-export' && rest.length >= 1) result = await library.previewExport(selection(rest[0]!), exportOptions(rest.slice(1)))
    else if (command === 'export' && rest.length >= 2) result = await library.exportFull(selection(rest[0]!), rest[1]!, exportOptions(rest.slice(2)))
    else if (command === 'preview-delta' && rest.length === 2) result = await library.previewDelta(selection(rest[0]!), selection(rest[1]!))
    else if (command === 'export-delta' && rest.length === 3) result = await library.exportDelta(selection(rest[0]!), selection(rest[1]!), rest[2]!)
    else if (command === 'preview-delta-import' && rest.length === 3) result = await library.previewDeltaImport(await document(rest[0]!), selection(rest[1]!), selection(rest[2]!))
    else if (command === 'import-delta' && rest.length === 5) result = await library.importDelta(await document(rest[0]!), selection(rest[1]!), selection(rest[2]!), generation(rest[3]), generation(rest[4]))
    else return { exitCode: 2, body: { ok: false, error: 'Commands: list, state, link, unlink, select, rollback, import, preview-import, import-copy, repairs, disable-repair, quarantine-repair, remove-repair, practice-list, practice-clear, practice-enable, practice-disable, delete-copy, remove-object, preview-export, export, preview-delta, export-delta, preview-delta-import, import-delta. See library documentation for arguments.' } }
    return { exitCode: 0, body: { ok: true, result } }
  } catch (error) { return { exitCode: 1, body: { ok: false, error: error instanceof Error ? error.message : 'Library operation failed' } } }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const result = await runLibraryCli(process.argv.slice(2), path.join(getCcHahaDir(), 'computer-use', 'plan-library'))
  process.stdout.write(`${JSON.stringify(result.body)}\n`)
  process.exitCode = result.exitCode
}
