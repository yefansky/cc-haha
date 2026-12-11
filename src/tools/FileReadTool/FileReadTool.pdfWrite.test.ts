import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { getChangedFiles } from '../../utils/attachments.js'
import { cacheToObject, cloneFileStateCache, createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import * as pdf from '../../utils/pdf.js'
import { getFsImplementation, setFsImplementation } from '../../utils/fsOperations.js'
import { FileWriteTool } from '../FileWriteTool/FileWriteTool.js'
import { FileReadTool } from './FileReadTool.js'
import { asciiPDF } from './fixtures/asciiPDF.js'

const directories: string[] = []
const originalSimple = process.env.CLAUDE_CODE_SIMPLE
const originalCheckpoints = process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
let pageCount: ReturnType<typeof spyOn>

beforeEach(() => {
  process.env.CLAUDE_CODE_SIMPLE = '1'
  process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = '1'
  // The fixture is a valid one-page PDF. Avoid depending on a system pdfinfo.
  pageCount = spyOn(pdf, 'getPDFPageCount').mockResolvedValue(1)
})

afterEach(async () => {
  pageCount.mockRestore()
  for (const [name, value] of [
    ['CLAUDE_CODE_SIMPLE', originalSimple],
    ['CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING', originalCheckpoints],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function context(): ToolUseContext {
  return {
    readFileState: createFileStateCacheWithSizeLimit(100),
    abortController: new AbortController(),
    updateFileHistoryState: () => {},
    getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
  } as unknown as ToolUseContext
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cc-haha-pdf-write-'))
  directories.push(root)
  const filePath = join(root, 'report.pdf')
  const original = asciiPDF('ORIGINAL')
  const replacement = asciiPDF('REPLACEMENT')
  await writeFile(filePath, original)
  return { root, filePath, original, replacement }
}

test('full PDF Read authorizes exact ASCII PDF replacement and keeps later Reads as documents', async () => {
  const { root, filePath, original, replacement } = await fixture()
  const ctx = context()
  const templatePath = join(root, 'template.txt')
  await writeFile(templatePath, replacement)
  const template = await FileReadTool.call({ file_path: templatePath }, ctx)
  expect(template.data.type).toBe('text')
  if (template.data.type !== 'text') throw new Error('Expected text template')
  expect(template.data.file.content).toBe(replacement)
  const input = { file_path: filePath, content: template.data.file.content }
  expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 2 })

  const result = await FileReadTool.call({ file_path: filePath }, ctx)
  expect(result.data.type).toBe('pdf')
  expect(result.newMessages?.[0]?.message.content).toMatchObject([
    { type: 'document', source: { data: Buffer.from(original).toString('base64') } },
  ])
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })

  // A cached PDF read must still send the document, not a text-range dedup stub.
  expect((await FileReadTool.call({ file_path: filePath }, ctx)).data.type).toBe('pdf')
  await FileWriteTool.call(input, ctx, undefined as never, { uuid: 'pdf-write-test' } as never)
  expect(await readFile(filePath)).toEqual(Buffer.from(replacement))
  const afterWrite = await FileReadTool.call({ file_path: filePath }, ctx)
  expect(afterWrite.data.type).toBe('pdf')
  if (afterWrite.data.type === 'pdf') {
    expect(Buffer.from(afterWrite.data.file.base64, 'base64')).toEqual(Buffer.from(replacement))
  }
  expect((await FileReadTool.call({ file_path: filePath }, ctx)).data.type).toBe('pdf')
  expect(await FileWriteTool.validateInput(input, context())).toMatchObject({ result: false, errorCode: 2 })
})

test('PDF authorization fits the file-state budget without retaining a binary text snapshot', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  // Much smaller than the PDF payload: authorization must not be evicted just
  // because a document's base64 expansion exceeds the text-cache budget.
  ctx.readFileState = createFileStateCacheWithSizeLimit(100, 64)
  await FileReadTool.call({ file_path: filePath }, ctx)
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toEqual({ result: true })
})

test('failed PDF Read never authorizes an existing target', async () => {
  const { filePath, replacement } = await fixture()
  await writeFile(filePath, 'invalid PDF')
  const ctx = context()
  await expect(FileReadTool.call({ file_path: filePath }, ctx)).rejects.toThrow('missing %PDF- header')
  expect(ctx.readFileState.has(filePath)).toBe(false)
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toMatchObject({ result: false, errorCode: 2 })
  expect(await readFile(filePath, 'utf8')).toBe('invalid PDF')
})

test('PDF page extraction neither grants full-file Write access nor dedups against a full Read', async () => {
  const { root, filePath, original, replacement } = await fixture()
  const extraction = spyOn(pdf, 'extractPDFPages').mockResolvedValue({
    success: true,
    data: { type: 'parts', file: { filePath, originalSize: Buffer.byteLength(original), outputDir: root, count: 1 } },
  })
  try {
    const ctx = context()
    const input = { file_path: filePath, content: replacement }
    expect((await FileReadTool.call({ file_path: filePath, pages: '1' }, ctx)).data.type).toBe('parts')
    expect(ctx.readFileState.has(filePath)).toBe(false)
    expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 2 })

    await FileReadTool.call({ file_path: filePath }, ctx)
    expect((await FileReadTool.call({ file_path: filePath, pages: '1' }, ctx)).data.type).toBe('parts')
    expect(extraction).toHaveBeenCalledTimes(2)
    expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })
  } finally {
    extraction.mockRestore()
  }
})

test('external PDF changes after Read are rejected in validation and immediately before Write', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const input = { file_path: filePath, content: replacement }
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })

  const changed = asciiPDF('EXTERNAL_CHANGE')
  const later = new Date((await stat(filePath)).mtimeMs + 2000)
  await writeFile(filePath, changed)
  await utimes(filePath, later, later)
  // Text-file change attachments must not refresh PDF authorization behind
  // the model's back when there is no PDF diff to send.
  expect(await getChangedFiles(ctx)).toEqual([])
  expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 3 })
  await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'stale-pdf-write' } as never))
    .rejects.toThrow('unexpectedly modified')
  expect(await readFile(filePath, 'utf8')).toBe(changed)

  await FileReadTool.call({ file_path: filePath }, ctx)
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })
  await FileWriteTool.call(input, ctx, undefined as never, { uuid: 'reread-pdf-write' } as never)
  expect(await readFile(filePath)).toEqual(Buffer.from(replacement))
})

test('a PDF changed during Read is not stamped with the later unread version', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  const actualRead = pdf.readPDF
  const later = new Date((await stat(filePath)).mtimeMs + 2000)
  const reading = spyOn(pdf, 'readPDF').mockImplementation(async path => {
    const result = await actualRead(path)
    await writeFile(path, asciiPDF('CHANGED_DURING_READ'))
    await utimes(path, later, later)
    return result
  })
  try {
    expect((await FileReadTool.call({ file_path: filePath }, ctx)).data.type).toBe('pdf')
    expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
      .toMatchObject({ result: false, errorCode: 3 })
  } finally {
    reading.mockRestore()
  }
})

test.each(['same', 'older'])('PDF external bytes changed with %s mtime are refused on validation and write', async mode => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const before = await stat(filePath)
  const changed = asciiPDF('EXTERNAL_CHANGED')
  await writeFile(filePath, changed)
  const preserved = new Date(before.mtimeMs - (mode === 'older' ? 2000 : 0))
  await utimes(filePath, preserved, preserved)
  const input = { file_path: filePath, content: replacement }
  expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 3 })
  await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'stale-mtime' } as never)).rejects.toThrow('unexpectedly modified')
  expect(await readFile(filePath, 'utf8')).toBe(changed)
})


test('same-length change after validation is rejected immediately before Write', async () => {
  const { filePath, original, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const input = { file_path: filePath, content: replacement }
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })
  const before = await stat(filePath)
  const changed = original.replace('ORIGINAL', 'MUTATION')
  expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original))
  await writeFile(filePath, changed)
  await utimes(filePath, before.atime, before.mtime)
  await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'changed-after-validation' } as never))
    .rejects.toThrow('unexpectedly modified')
  expect(await readFile(filePath, 'utf8')).toBe(changed)
})

test('PDF bytes shown to the model determine the fingerprint even when mtime is restored during Read', async () => {
  const { filePath, original, replacement } = await fixture()
  const ctx = context()
  const before = await stat(filePath)
  const actualRead = pdf.readPDF
  const changed = original.replace('ORIGINAL', 'MUTATION')
  const reading = spyOn(pdf, 'readPDF').mockImplementation(async path => {
    const result = await actualRead(path)
    await writeFile(path, changed)
    await utimes(path, before.atime, before.mtime)
    return result
  })
  try {
    const result = await FileReadTool.call({ file_path: filePath }, ctx)
    if (result.data.type !== 'pdf') throw new Error('Expected PDF')
    expect(Buffer.from(result.data.file.base64, 'base64')).toEqual(Buffer.from(original))
    expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
      .toMatchObject({ result: false, errorCode: 3 })
  } finally {
    reading.mockRestore()
  }
})

test('PDF fingerprint survives cloning and serialization while consuming cache budget', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  ctx.readFileState = createFileStateCacheWithSizeLimit(100, 64)
  await FileReadTool.call({ file_path: filePath }, ctx)
  const fingerprint = ctx.readFileState.get(filePath)?.pdfSha256
  expect(fingerprint).toHaveLength(64)
  expect(ctx.readFileState.calculatedSize).toBe(64)
  const cloned = cloneFileStateCache(ctx.readFileState)
  expect(cacheToObject(cloned)[filePath]?.pdfSha256).toBe(fingerprint)
  ctx.readFileState = cloned
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx)).toEqual({ result: true })
  const tooSmall = createFileStateCacheWithSizeLimit(100, 63)
  tooSmall.load(cloned.dump())
  expect(tooSmall.has(filePath)).toBe(false)
})

test('PDF unchanged bytes with newer mtime retain existing validation behavior', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const before = await stat(filePath)
  const later = new Date(before.mtimeMs + 2000)
  await utimes(filePath, later, later)
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toMatchObject({ result: false, errorCode: 3 })
})


test('denied PDF Write does not stat or hash an unauthorized path', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const originalFs = getFsImplementation()
  let probes = 0
  setFsImplementation({
    ...originalFs,
    stat: async (...args) => { probes++; return originalFs.stat(...args) },
    readFileBytes: async (...args) => { probes++; return originalFs.readFileBytes(...args) },
  })
  try {
    const posixPath = filePath.replaceAll('\\', '/')
    const pattern = posixPath.replace(/^([A-Za-z]):/, (_, drive) => `//${drive.toLowerCase()}`)
    ctx.getAppState = () => ({
      toolPermissionContext: { ...getEmptyToolPermissionContext(), alwaysDenyRules: { session: [`Edit(${pattern})`] } },
    } as never)
    expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
      .toMatchObject({ result: false, errorCode: 1 })
    expect(probes).toBe(0)
  } finally {
    setFsImplementation(originalFs)
  }
})

test('UNC validation does not stat or hash remote paths', async () => {
  const ctx = context()
  const filePath = '\\\\example.invalid\\share\\report.pdf'
  ctx.readFileState.set(filePath, { content: '', timestamp: 0, offset: 1, limit: undefined, pdfSha256: 'a'.repeat(64) })
  const originalFs = getFsImplementation()
  let probes = 0
  setFsImplementation({
    ...originalFs,
    stat: async (...args) => { probes++; return originalFs.stat(...args) },
    readFileBytes: async (...args) => { probes++; return originalFs.readFileBytes(...args) },
  })
  try {
    expect(await FileWriteTool.validateInput({ file_path: filePath, content: 'replacement' }, ctx)).toEqual({ result: true })
    expect(probes).toBe(0)
  } finally {
    setFsImplementation(originalFs)
  }
})

test('failed PDF fingerprint reads fail closed during validation and execution', async () => {
  const { filePath, original, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const input = { file_path: filePath, content: replacement }
  const originalFs = getFsImplementation()
  setFsImplementation({
    ...originalFs,
    readFileBytes: async () => { throw new Error('injected hash read failure') },
    readSync: () => { throw new Error('injected sync hash read failure') },
  })
  try {
    expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 3 })
    await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'hash-read-failure' } as never))
      .rejects.toThrow('injected sync hash read failure')
    expect(await readFile(filePath, 'utf8')).toBe(original)
  } finally {
    setFsImplementation(originalFs)
  }
})

test('a PDF deleted after Read is not silently recreated', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  await rm(filePath)
  const input = { file_path: filePath, content: replacement }
  expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 3 })
  await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'deleted-pdf' } as never)).rejects.toThrow()
  expect(await Bun.file(filePath).exists()).toBe(false)
})


test('PDF replaced by an oversized file is read only up to the limit even if it grows after stat', async () => {
  const { filePath, original, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const originalFs = getFsImplementation()
  let asyncLimit: number | undefined
  let syncLimit: number | undefined
  setFsImplementation({
    ...originalFs,
    // Emulate growth after stat without changing the initial cached authorization.
    readFileBytes: async (_path, limit) => { asyncLimit = limit; return Buffer.alloc(limit!) },
    readSync: (_path, options) => { syncLimit = options.length; return { buffer: Buffer.alloc(options.length), bytesRead: options.length } },
  })
  try {
    const input = { file_path: filePath, content: replacement }
    expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 3 })
    expect(asyncLimit).toBe(Buffer.byteLength(original) + 1)
    await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'oversized-pdf' } as never)).rejects.toThrow()
    expect(syncLimit).toBe(Buffer.byteLength(original) + 1)
    expect(await readFile(filePath, 'utf8')).toBe(original)
  } finally {
    setFsImplementation(originalFs)
  }
})
