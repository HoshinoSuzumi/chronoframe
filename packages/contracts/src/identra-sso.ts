/** Pure edge-safe contracts, helpers, and Web Crypto secret cipher for Uniiem ID (Identra) SSO. */

export const IDENTRA_SSO_MODES = ['optional', 'primary'] as const
export type IdentraSsoMode = (typeof IDENTRA_SSO_MODES)[number]

export const IDENTRA_LINK_STATUSES = ['active', 'frozen', 'revoked'] as const
export type IdentraLinkStatus = (typeof IDENTRA_LINK_STATUSES)[number]

export const IDENTRA_AUTH_TX_PURPOSES = ['login', 'link'] as const
export type IdentraAuthTxPurpose = (typeof IDENTRA_AUTH_TX_PURPOSES)[number]

export const IDENTRA_ONBOARDING_MODES = ['claim'] as const
export type IdentraOnboardingMode = (typeof IDENTRA_ONBOARDING_MODES)[number]

export const IDENTRA_DEFAULT_BUTTON_LABEL = 'Uniiem ID'

export const IDENTRA_ERROR_CODES = [
  'sso_disabled',
  'invalid_request',
  'transaction_expired',
  'callback_failed',
  'email_not_verified',
  'mfa_required',
  'missing_email',
  'account_frozen',
  'account_revoked',
  'account_suspended',
  'account_deleted',
  'email_already_bound',
  'already_bound_other',
  'already_linked',
  'session_mismatch',
  'last_login_method',
  'onboarding_expired',
  'invalid_credentials',
  'two_factor_required',
  'invalid_two_factor_code',
  'email_code_required',
  'invalid_email_code',
] as const
export type IdentraErrorCode = (typeof IDENTRA_ERROR_CODES)[number]

export interface IdentraSsoEndpoints {
  redirectUri: string
  postLogoutRedirectUri: string
  backchannelLogoutUri: string
  webhookUrl: string
}

export interface IdentraSsoPublicConfig {
  enabled: boolean
  mode: IdentraSsoMode
  buttonLabel: string
}

export interface IdentraSsoAdminConfig {
  enabled: boolean
  mode: IdentraSsoMode
  issuerUrl: string
  clientId: string
  hasClientSecret: boolean
  clientSecretMasked: string
  hasWebhookSecret: boolean
  webhookSecretMasked: string
  buttonLabel: string
  redirectUri: string
  postLogoutRedirectUri: string
  backchannelLogoutUri: string
  webhookUrl: string
  revision: number
  updatedAt: string | null
  updatedBy: number | null
}

export interface SaveIdentraSsoConfigInput {
  enabled: boolean
  mode: IdentraSsoMode
  issuerUrl: string
  clientId: string
  clientSecret?: string
  webhookSecret?: string
  clearClientSecret?: boolean
  clearWebhookSecret?: boolean
  buttonLabel: string
  revision: number
  reason: string
}

export interface IdentraSsoTestResult {
  ok: boolean
  issuer: string | null
  authorizationEndpoint: string | null
  tokenEndpoint: string | null
  endSessionEndpoint: string | null
  jwksUri: string | null
  es256KeyCount: number
  backchannelLogoutSupported: boolean
  message: string
}

export interface IdentraLinkStatusDto {
  enabled: boolean
  buttonLabel: string
  linked: boolean
  status: IdentraLinkStatus | null
  issuer: string | null
  subject: string | null
  externalEmail: string | null
  externalEmailVerified: boolean
  externalName: string | null
  externalAvatarUrl: string | null
  linkedAt: string | null
  accountPortalUrl: string | null
  canUnlink: boolean
  unlinkBlockedReason: IdentraErrorCode | null
}

export interface IdentraSecretCipher {
  encrypt(plaintext: string): Promise<string>
  decrypt(envelope: string): Promise<string>
}

export function isIdentraSsoMode(value: unknown): value is IdentraSsoMode {
  return (
    typeof value === 'string' &&
    (IDENTRA_SSO_MODES as readonly string[]).includes(value)
  )
}

export function isIdentraLinkStatus(
  value: unknown,
): value is IdentraLinkStatus {
  return (
    typeof value === 'string' &&
    (IDENTRA_LINK_STATUSES as readonly string[]).includes(value)
  )
}

export function isIdentraAuthTxPurpose(
  value: unknown,
): value is IdentraAuthTxPurpose {
  return (
    typeof value === 'string' &&
    (IDENTRA_AUTH_TX_PURPOSES as readonly string[]).includes(value)
  )
}

export function isIdentraErrorCode(value: unknown): value is IdentraErrorCode {
  return (
    typeof value === 'string' &&
    (IDENTRA_ERROR_CODES as readonly string[]).includes(value)
  )
}

const IDENTRA_CRYPTO_SALT = 'chronoframe-identra-sso-v1'
const IDENTRA_CRYPTO_INFO = 'chronoframe:identra:secrets:v1'
const IDENTRA_ENVELOPE_VERSION = 'v1'
const IDENTRA_IV_BYTES = 12
const IDENTRA_TAG_BYTES = 16
const IDENTRA_MAX_ENVELOPE_LENGTH = 65536

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/**
 * Edge-safe HKDF-SHA256 -> AES-256-GCM cipher using the canonical
 * `v1:<12B_iv_b64>:<16B_tag_b64>:<ciphertext_b64>` envelope format.
 */
export async function identraSecretCipher(
  secret: string,
): Promise<IdentraSecretCipher> {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Identra secret encryption unavailable')
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  )
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode(IDENTRA_CRYPTO_SALT),
      info: textEncoder.encode(IDENTRA_CRYPTO_INFO),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )

  return {
    async encrypt(plaintext: string): Promise<string> {
      if (plaintext === '') return ''
      const iv = crypto.getRandomValues(new Uint8Array(IDENTRA_IV_BYTES))
      const combined = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, tagLength: IDENTRA_TAG_BYTES * 8 },
          aesKey,
          textEncoder.encode(plaintext),
        ),
      )
      const ciphertext = combined.subarray(
        0,
        combined.length - IDENTRA_TAG_BYTES,
      )
      const tag = combined.subarray(combined.length - IDENTRA_TAG_BYTES)
      return `${IDENTRA_ENVELOPE_VERSION}:${encodeBase64(iv)}:${encodeBase64(tag)}:${encodeBase64(ciphertext)}`
    },
    async decrypt(envelope: string): Promise<string> {
      if (envelope === '') return ''
      if (envelope.length > IDENTRA_MAX_ENVELOPE_LENGTH) {
        throw new Error('Invalid Identra secret envelope')
      }
      const parts = envelope.split(':')
      if (parts.length !== 4 || parts[0] !== IDENTRA_ENVELOPE_VERSION) {
        throw new Error('Invalid Identra secret envelope')
      }
      const ivB64 = parts[1]
      const tagB64 = parts[2]
      const ctB64 = parts[3]
      if (!ivB64 || !tagB64 || ctB64 === undefined) {
        throw new Error('Invalid Identra secret envelope')
      }
      const iv = decodeBase64(ivB64)
      const tag = decodeBase64(tagB64)
      const ciphertext = decodeBase64(ctB64)
      if (iv.length !== IDENTRA_IV_BYTES || tag.length !== IDENTRA_TAG_BYTES) {
        throw new Error('Invalid Identra secret envelope')
      }
      const combined = new Uint8Array(ciphertext.length + tag.length)
      combined.set(ciphertext, 0)
      combined.set(tag, ciphertext.length)
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, tagLength: IDENTRA_TAG_BYTES * 8 },
        aesKey,
        combined,
      )
      return textDecoder.decode(decrypted)
    },
  }
}

export function maskIdentraSecret(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.length <= 8) return `••••${trimmed.slice(-2)}`
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`
}

export function normalizeIdentraButtonLabel(value: unknown): string {
  if (typeof value !== 'string') return IDENTRA_DEFAULT_BUTTON_LABEL
  const trimmed = value.trim()
  return trimmed || IDENTRA_DEFAULT_BUTTON_LABEL
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1
  }
  return end === value.length ? value : value.slice(0, end)
}

export function normalizeIdentraIssuerUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Issuer URL must use https:// or http://')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Issuer URL must not contain embedded credentials')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Issuer URL must not contain query parameters or fragments')
  }
  const pathname = trimTrailingSlashes(parsed.pathname)
  return `${parsed.origin}${pathname}`
}

export function parseIdentraWebhookSecrets(
  raw: string | null | undefined,
): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(/[,\r\n]+/)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export function isLoopbackHttpUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  )
}

export function shouldAllowInsecureIdentraRequests(
  urls: readonly (string | null | undefined)[],
  allowInsecureEnv?: boolean | string,
): boolean {
  if (allowInsecureEnv === true) return true
  if (
    typeof allowInsecureEnv === 'string' &&
    allowInsecureEnv.trim().toLowerCase() === 'true'
  ) {
    return true
  }
  const httpUrls: string[] = []
  for (const raw of urls) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    if (/^http:\/\//i.test(trimmed)) {
      httpUrls.push(trimmed)
      continue
    }
    try {
      if (new URL(trimmed).protocol === 'http:') {
        httpUrls.push(trimmed)
      }
    } catch {
      // Non-http or malformed URLs are left to caller validation.
    }
  }
  if (httpUrls.length === 0) return false
  return httpUrls.every((candidate) => isLoopbackHttpUrl(candidate))
}

export function identraSsoEndpoints(portalOrigin: string): IdentraSsoEndpoints {
  let origin = trimTrailingSlashes(portalOrigin.trim())
  try {
    origin = new URL(origin).origin
  } catch {
    // Keep trimmed origin fallback when called without a full URL.
  }
  return {
    redirectUri: `${origin}/api/auth/identra/callback`,
    postLogoutRedirectUri: `${origin}/`,
    backchannelLogoutUri: `${origin}/api/auth/identra/backchannel-logout`,
    webhookUrl: `${origin}/api/auth/identra/webhook`,
  }
}

export function resolveIdentraExternalAvatarUrl(
  issuer: string,
  subject: string,
  explicitAvatarUrl?: string | null,
): string | null {
  const explicit = explicitAvatarUrl?.trim()
  if (explicit) return explicit
  const base = trimTrailingSlashes(issuer.trim())
  if (base && subject.startsWith('usr_')) {
    return `${base}/api/v1/avatars/${encodeURIComponent(subject)}`
  }
  return null
}
