/** A provider's protected marker applies to this node and its entire subtree. */
export function isProtectedNode(node: Record<string, unknown>): boolean {
  const flags = ['sensitive', 'isSensitive', 'is_sensitive', 'protected', 'isProtected', 'is_protected', 'secure', 'isSecure', 'is_secure', 'password', 'isPassword', 'is_password']
  if (flags.some(key => node[key] === true)) return true
  const marker = /password|protected|secure|sensitive/i
  return (typeof node.role === 'string' && marker.test(node.role)) || (Array.isArray(node.states) && node.states.some(state => typeof state === 'string' && marker.test(state)))
}
