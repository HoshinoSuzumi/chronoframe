import { parseAccountProfile } from '../../../../packages/contracts/src/account-profile.ts'

const MAX_AVATAR_BYTES = 300 * 1024
const MAX_INLINE_DATA_URI_LENGTH = 65536
const MAX_AVATAR_URL_LENGTH = 2048
const AVATAR_FETCH_TIMEOUT_MS = 8_000

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const INLINE_PROFILE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export class IdentraAvatarError extends Error {
  statusCode: number
  code: string
  constructor(statusCode: number, message: string, code = 'invalid_request') {
    super(message)
    this.name = 'IdentraAvatarError'
    this.statusCode = statusCode
    this.code = code
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function parseIpv4Octets(
  hostname: string,
): [number, number, number, number] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return null
  const parts = hostname.split('.')
  const octets: number[] = []
  for (const part of parts) {
    if (part.length > 1 && part.startsWith('0')) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return octets as [number, number, number, number]
}

function isNonStandardNumericIpv4(hostname: string): boolean {
  if (/^\d+$/.test(hostname)) return true
  if (/^0x[0-9a-f]+$/i.test(hostname)) return true
  const labels = hostname.split('.')
  if (
    labels.length >= 2 &&
    labels.length <= 4 &&
    labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/i.test(label))
  ) {
    return true
  }
  return false
}

export function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const hostname = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (!hostname) return true
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home.arpa')
  ) {
    return true
  }

  // IPv6 literal checks (loopback, unspecified, ULA fc00::/7, link-local fe80::/10, multicast, IPv4-mapped).
  if (hostname.includes(':')) {
    if (
      hostname === '::' ||
      hostname === '::1' ||
      hostname.startsWith('::ffff:') ||
      hostname.startsWith('fc') ||
      hostname.startsWith('fd') ||
      /^fe[89ab]/i.test(hostname) ||
      hostname.startsWith('ff')
    ) {
      return true
    }
    // Block all other raw IPv6 addresses for external avatar URLs (require public DNS host).
    return true
  }

  // Reject single-label hostnames (e.g. `metadata`, `intranet`, `localhost`).
  if (!hostname.includes('.')) return true

  const ipv4 = parseIpv4Octets(hostname)
  if (ipv4) {
    const [a, b] = ipv4
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true
    return false
  }

  if (isNonStandardNumericIpv4(hostname)) return true
  return false
}

export function validateIdentraAvatarUrl(
  rawUrl: string,
  issuerUrl: string,
  allowInsecureRequests: boolean,
): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_AVATAR_URL_LENGTH) {
    throw new IdentraAvatarError(400, 'Invalid avatar URL')
  }
  let parsed: URL
  let issuer: URL
  try {
    parsed = new URL(trimmed)
    issuer = new URL(issuerUrl)
  } catch {
    throw new IdentraAvatarError(400, 'Invalid avatar URL')
  }
  if (parsed.username || parsed.password) {
    throw new IdentraAvatarError(400, 'Avatar URL must not contain credentials')
  }
  if (parsed.origin === issuer.origin) {
    if (
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && allowInsecureRequests)
    ) {
      return parsed
    }
    throw new IdentraAvatarError(400, 'Insecure avatar URL is not allowed')
  }
  if (parsed.protocol !== 'https:') {
    throw new IdentraAvatarError(400, 'External avatar URL must use HTTPS')
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new IdentraAvatarError(400, 'Avatar host is not allowed')
  }
  return parsed
}

function hasValidImageMagicBytes(mime: string, bytes: Uint8Array): boolean {
  if (mime === 'image/png') {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    )
  }
  if (mime === 'image/jpeg') {
    return (
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    )
  }
  if (mime === 'image/webp') {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    )
  }
  if (mime === 'image/gif') {
    return (
      bytes.length >= 6 &&
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    )
  }
  return false
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new IdentraAvatarError(400, 'Avatar exceeds maximum size')
    }
  }
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => undefined)
    throw new IdentraAvatarError(502, 'Avatar fetch timed out')
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (signal?.aborted) {
      throw new IdentraAvatarError(502, 'Avatar fetch timed out')
    }
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
      throw new IdentraAvatarError(400, 'Avatar size out of bounds')
    }
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let rejectOnAbort: ((error: Error) => void) | null = null
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        rejectOnAbort = reject
      })
    : null
  const onAbort = () => {
    rejectOnAbort?.(new IdentraAvatarError(502, 'Avatar fetch timed out'))
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const readPromise = reader.read()
      if (abortPromise) {
        void readPromise.catch(() => undefined)
      }
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise
      if (signal?.aborted) {
        throw new IdentraAvatarError(502, 'Avatar fetch timed out')
      }
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new IdentraAvatarError(400, 'Avatar exceeds maximum size')
      }
      chunks.push(value)
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  if (signal?.aborted) {
    throw new IdentraAvatarError(502, 'Avatar fetch timed out')
  }
  if (total === 0) {
    throw new IdentraAvatarError(400, 'Empty avatar response')
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * Fetches and validates an Identra avatar with strict SSRF protection, returning
 * a value guaranteed to pass ChronoFrame's `parseAccountProfile` validation.
 */
export async function fetchAndValidateIdentraAvatar(options: {
  avatarUrl: string
  issuerUrl: string
  allowInsecureRequests: boolean
  fetchFn?: typeof globalThis.fetch
  nowMs?: number
  timeoutMs?: number
}): Promise<string> {
  const { fetchFn } = options
  const parsed = validateIdentraAvatarUrl(
    options.avatarUrl,
    options.issuerUrl,
    options.allowInsecureRequests,
  )
  const issuer = new URL(options.issuerUrl)
  const fetchUrl = new URL(parsed.toString())
  if (
    fetchUrl.origin === issuer.origin &&
    fetchUrl.pathname.startsWith('/api/v1/avatars/')
  ) {
    fetchUrl.searchParams.delete('v')
  }

  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : AVATAR_FETCH_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response | undefined
  let bodyHandled = false
  try {
    const requestInit: RequestInit = {
      method: 'GET',
      redirect: 'error',
      headers: {
        accept: 'image/png, image/jpeg, image/webp, image/gif',
      },
      signal: controller.signal,
    }
    try {
      // Invoke destructured `fetchFn` bare (never `options.fetchFn(...)`) or
      // direct `globalThis.fetch(...)` so Cloudflare Workers never throws
      // `TypeError: Illegal invocation`.
      response = await (fetchFn && fetchFn !== globalThis.fetch
        ? fetchFn(fetchUrl.toString(), requestInit)
        : globalThis.fetch(fetchUrl.toString(), requestInit))
    } catch {
      throw new IdentraAvatarError(502, 'Unable to fetch avatar')
    }

    if (!response.ok) {
      bodyHandled = true
      await response.body?.cancel().catch(() => undefined)
      throw new IdentraAvatarError(502, 'Avatar endpoint returned an error')
    }

    const rawContentType = (response.headers.get('content-type') || '')
      .split(';')[0]!
      .trim()
      .toLowerCase()
    const mime = rawContentType === 'image/jpg' ? 'image/jpeg' : rawContentType
    if (!ALLOWED_IMAGE_MIMES.has(mime)) {
      bodyHandled = true
      await response.body?.cancel().catch(() => undefined)
      throw new IdentraAvatarError(400, 'Unsupported avatar content type')
    }

    let bytes: Uint8Array
    try {
      bytes = await readBoundedBytes(
        response,
        MAX_AVATAR_BYTES,
        controller.signal,
      )
      bodyHandled = true
    } catch (error) {
      bodyHandled = true
      if (error instanceof IdentraAvatarError) throw error
      throw new IdentraAvatarError(502, 'Unable to fetch avatar')
    }

    if (!hasValidImageMagicBytes(mime, bytes)) {
      throw new IdentraAvatarError(400, 'Invalid avatar image data')
    }

    if (INLINE_PROFILE_MIMES.has(mime)) {
      const dataUri = `data:${mime};base64,${encodeBase64(bytes)}`
      if (dataUri.length <= MAX_INLINE_DATA_URI_LENGTH) {
        parseAccountProfile({ name: 'Avatar', image: dataUri })
        return dataUri
      }
    }

    if (parsed.protocol === 'https:') {
      const storedUrl = new URL(parsed.toString())
      if (
        storedUrl.origin === issuer.origin &&
        storedUrl.pathname.startsWith('/api/v1/avatars/')
      ) {
        storedUrl.searchParams.set('v', String(options.nowMs ?? Date.now()))
      }
      const candidate = storedUrl.toString()
      if (candidate.length <= MAX_AVATAR_URL_LENGTH) {
        parseAccountProfile({ name: 'Avatar', image: candidate })
        return candidate
      }
    }

    throw new IdentraAvatarError(
      400,
      'Avatar image cannot be stored in profile format',
    )
  } finally {
    clearTimeout(timer)
    if (response && !bodyHandled) {
      await response.body?.cancel().catch(() => undefined)
    }
  }
}
