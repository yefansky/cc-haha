// Runtime-only provenance: a model-provided object cannot join this set.
const invalidInputs = new WeakSet<object>()
export function invalidToolInput(): Record<string, never> {
  const input = {}
  invalidInputs.add(input)
  return input
}
export function isInvalidToolInput(input: unknown): boolean {
  return typeof input === 'object' && input !== null && invalidInputs.has(input)
}
