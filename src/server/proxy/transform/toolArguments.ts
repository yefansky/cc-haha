function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseOpenAIToolArguments(value: unknown): Record<string, unknown> {
  if (value === undefined || value === '') return {}

  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      if (isRecord(parsed)) return parsed
    } catch {
      throw new InvalidProviderToolArgumentsError()
    }
    throw new InvalidProviderToolArgumentsError()
  }

  if (isRecord(value)) return value

  throw new InvalidProviderToolArgumentsError()
}

export function stringifyOpenAIToolArguments(value: unknown): string {
  if (value == null || value === '') return ''
  return typeof value === 'string' ? value : JSON.stringify(value)
}
export class InvalidProviderToolArgumentsError extends Error {
  constructor() { super('Invalid tool arguments from provider') }
}
