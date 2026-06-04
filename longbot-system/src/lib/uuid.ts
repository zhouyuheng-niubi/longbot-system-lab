export function safeRandomUUID(): string {
  const c = globalThis.crypto as Crypto | undefined

  if (c && typeof (c as Crypto & { randomUUID?: () => string }).randomUUID === 'function') {
    return (c as Crypto & { randomUUID: () => string }).randomUUID()
  }

  // RFC4122 v4 fallback using getRandomValues
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    c.getRandomValues(bytes)
    bytes[6] = (bytes[6] & 0x0f) | 0x40 // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10

    const hex: string[] = []
    for (const b of bytes) hex.push(b.toString(16).padStart(2, '0'))
    return (
      hex.slice(0, 4).join('') + '-' +
      hex.slice(4, 6).join('') + '-' +
      hex.slice(6, 8).join('') + '-' +
      hex.slice(8, 10).join('') + '-' +
      hex.slice(10, 16).join('')
    )
  }

  // Last-resort (non-crypto) fallback: unique enough for UI message ids
  return `fallback-${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`
}

