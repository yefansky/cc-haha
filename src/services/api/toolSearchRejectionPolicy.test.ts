import { expect, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import { isExplicitToolReferenceRejection } from './toolSearchRejectionPolicy.js'

// Contract under review: only a structured 400 whose exact param path appears
// in this request's reference paths, and whose message is precisely
// "<param>: tool_reference is not supported", may qualify for one request-local
// rebuild. A positive result is not proof a remote proxy performed no action.
const path = 'messages.5.content.0.content.0.type'
const headers = new Headers()
const apiError = (status: number, body: unknown) => new APIError(status, body, undefined, headers)
const structured = (param = path, message = `${param}: tool_reference is not supported`) => ({
  type: 'error', error: { type: 'invalid_request_error', param, message },
})
const base = { requestToolReferencePaths: [path], signalAborted: false, retryBudgetRemaining: 1 }

test('matches explicit structured rejection at the exact tool reference path', () => {
  expect(isExplicitToolReferenceRejection({ ...base, error: apiError(400, structured()) })).toBe(true)
})

test.each([
  ['ordinary invalid request', apiError(400, { type: 'error', error: { type: 'invalid_request_error', param: path, message: 'invalid request' } })],
  ['authentication response', apiError(401, structured())],
  ['permission response', apiError(403, structured())],
  ['server response', apiError(500, structured())],
  ['plain Error impersonation', new Error(`${path}: tool_reference is not supported`)],
  ['missing structured body', apiError(400, null)],
  ['wrong error type', apiError(400, { type: 'error', error: { type: 'authentication_error', param: path, message: `${path}: tool_reference is not supported` } })],
  ['missing param', apiError(400, { type: 'error', error: { type: 'invalid_request_error', message: `${path}: tool_reference is not supported` } })],
  ['wrong field path', apiError(400, structured('messages.2.content.0.type'))],
  ['message merely echoes reference', apiError(400, structured(path, `${path}: invalid other field; saw tool_reference`))],
  ['message contradicts rejection', apiError(400, structured(path, `${path}: tool_reference is not supported but retry is forbidden`))],
  ['free text without exact path', apiError(400, structured(path, 'tool_reference is not supported'))],
] as const)('rejects %s', (_label, error) => {
  expect(isExplicitToolReferenceRejection({ ...base, error })).toBe(false)
})

test.each([
  ['no reference in actual request', { requestToolReferencePaths: [] }],
  ['different reference path', { requestToolReferencePaths: ['messages.4.content.0.content.0.type'] }],
  ['cancelled request', { signalAborted: true }],
  ['zero retry budget', { retryBudgetRemaining: 0 }],
  ['negative retry budget', { retryBudgetRemaining: -1 }],
] as const)('rejects when %s', (_label, override) => {
  expect(isExplicitToolReferenceRejection({ ...base, ...override, error: apiError(400, structured()) })).toBe(false)
})
