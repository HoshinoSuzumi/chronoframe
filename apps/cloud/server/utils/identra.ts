import {
  IdentraClient,
  sanitizeReturnTo,
  type IdentraClientConfig,
} from '@uniiem/identra/oidc'
import {
  identraSecretCipher,
  identraSsoEndpoints,
  isIdentraAuthTxPurpose,
  isIdentraErrorCode,
  shouldAllowInsecureIdentraRequests,
  trimTrailingSlashes,
  type IdentraAuthTxPurpose,
  type IdentraErrorCode,
} from '@chronoframe/contracts/identra-sso'
import type { PlatformD1 } from '@chronoframe/platform'
import {
  getIdentraIdentityLinkBySubject,
  getIdentraRevocationFence,
  insertIdentraSessionMeta,
  type IdentraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { makeSignature } from 'better-auth/crypto'
import {
  defineEventHandler,
  getHeader,
  getRequestWebStream,
  setCookie,
  setResponseHeader,
  setResponseStatus,
  type EventHandler,
  type EventHandlerRequest,
  type H3Event,
} from 'h3'
import { accountTwoFactorPolicy } from '../../../../packages/platform/src/account-security.ts'
import { signupOfferForRegistration } from '../../../../packages/platform/src/subscriptions.ts'
import { createEmailCodeCrypto } from '../../../shared/platform/crypto.ts'
import { readSiteBody } from '../../../shared/platform/json.ts'
import type { createAccountAuth } from './account-auth.ts'
import { constantTimeEqualStrings } from './identra-totp.ts'

export type IdentraFetchLike = NonNullable<IdentraClientConfig['fetch']>

export type IdentraPublicErrorCode =
  | IdentraErrorCode
  | 'SESSION_IS_NOT_FRESH'
  | 'SESSION_NOT_FRESH'
  | 'LOGIN_METHOD_REQUIRED'

const EXTRA_PUBLIC_CODES = new Set<string>([
  'SESSION_IS_NOT_FRESH',
  'SESSION_NOT_FRESH',
  'LOGIN_METHOD_REQUIRED',
])

const AUTH_LOOP_PREFIXES = [
  '/signin',
  '/signup',
  '/auth',
  '/forgot-password',
  '/reset-password',
  '/api',
] as const

const MAX_CLIENT_CACHE_ENTRIES = 8
const ONBOARDING_OTP_TTL_MS = 10 * 60_000
const ONBOARDING_OTP_MAX_ATTEMPTS = 5
const DEFAULT_CLOCK_TOLERANCE_SECONDS = 60

export const IDENTRA_TX_BINDING_COOKIE = '__Host-chronoframe-identra-tx'
const MAX_TX_BINDING_COOKIE_LENGTH = 512

const textEncoder = new TextEncoder()

let testIdentraFetch: IdentraFetchLike | null = null
let fetchGeneration = 0
const defaultClientCache = new Map<string, IdentraClient>()
const serviceBindingClientCache = new WeakMap<
  object,
  Map<string, IdentraClient>
>()

export class IdentraRouteError extends Error {
  statusCode: number
  code: IdentraPublicErrorCode
  constructor(
    statusCode: number,
    code: IdentraPublicErrorCode,
    message = 'Identra request failed',
  ) {
    super(message)
    this.name = 'IdentraRouteError'
    this.statusCode = statusCode
    this.code = code
  }
}

export function setIdentraFetchForTest(fn: IdentraFetchLike | null): void {
  testIdentraFetch = fn
  fetchGeneration += 1
  defaultClientCache.clear()
}

export function clearIdentraClientCacheForTest(): void {
  defaultClientCache.clear()
}

export function getIdentraFetchGeneration(): number {
  return fetchGeneration
}

export interface IdentraPlatformRuntimeLike {
  portalOrigin: string
  secret: string
  storageSecret: string
  emailFrom?: string
  identraAllowInsecureHttp?: string | boolean
  identraEncryptionKey?: string
}

function runtimeProcessEnv(name: string): string {
  const proc = (
    globalThis as {
      process?: { env?: Record<string, string | undefined> }
    }
  ).process
  const value = proc?.env?.[name]
  return typeof value === 'string' ? value.trim() : ''
}

export function resolveIdentraEncryptionSecret(
  config: Pick<
    IdentraPlatformRuntimeLike,
    'identraEncryptionKey' | 'storageSecret'
  >,
  cfEnv?: Record<string, unknown>,
): string {
  const override = config.identraEncryptionKey?.trim()
  if (override) return override
  const envOverride =
    typeof cfEnv?.NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY === 'string'
      ? cfEnv.NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY.trim()
      : ''
  if (envOverride) return envOverride
  const processOverride = runtimeProcessEnv(
    'NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY',
  )
  if (processOverride) return processOverride
  const storage = config.storageSecret?.trim()
  if (storage) return storage
  const envStorage =
    typeof cfEnv?.NUXT_PLATFORM_STORAGE_SECRET === 'string'
      ? cfEnv.NUXT_PLATFORM_STORAGE_SECRET.trim()
      : ''
  return envStorage
}

export function resolveIdentraAllowInsecure(
  config: Partial<
    Pick<IdentraPlatformRuntimeLike, 'identraAllowInsecureHttp'>
  > &
    Record<string, unknown>,
  cfEnv?: Record<string, unknown>,
): string | boolean {
  if (config.identraAllowInsecureHttp === true) return true
  if (
    typeof config.identraAllowInsecureHttp === 'string' &&
    config.identraAllowInsecureHttp.trim()
  ) {
    return config.identraAllowInsecureHttp.trim()
  }
  const envVal = cfEnv?.IDENTRA_ALLOW_INSECURE_HTTP
  if (envVal === true) return true
  if (typeof envVal === 'string' && envVal.trim()) {
    return envVal.trim()
  }
  const processVal = runtimeProcessEnv('IDENTRA_ALLOW_INSECURE_HTTP')
  if (processVal) return processVal
  return ''
}

export function resolveIdentraFetch(cfEnv?: Record<string, unknown>): {
  fetchFn?: IdentraFetchLike
  bindingKey: object | null
  fetchCacheKey: string
} {
  if (testIdentraFetch) {
    return {
      fetchFn: testIdentraFetch,
      bindingKey: null,
      fetchCacheKey: `test:${fetchGeneration}`,
    }
  }
  const binding = cfEnv?.IDENTRA as
    | { fetch?: typeof globalThis.fetch }
    | undefined
  if (
    binding &&
    typeof binding === 'object' &&
    typeof binding.fetch === 'function'
  ) {
    return {
      fetchFn: binding.fetch.bind(binding),
      bindingKey: binding,
      fetchCacheKey: `binding:${fetchGeneration}`,
    }
  }
  return {
    fetchFn: undefined,
    bindingKey: null,
    fetchCacheKey: `global:${fetchGeneration}`,
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(value),
  )
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

function setBoundedCache(
  cache: Map<string, IdentraClient>,
  key: string,
  client: IdentraClient,
): void {
  if (cache.size >= MAX_CLIENT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, client)
}

function normalizeIdentraCustomFetch(
  customFetch?: IdentraFetchLike,
): IdentraFetchLike | undefined {
  if (!customFetch || customFetch === globalThis.fetch) {
    return undefined
  }
  return (input, init) => customFetch(input, init)
}

/**
 * Returns a dynamically memoized `IdentraClient` keyed by SHA-256 fingerprint of
 * runtime configuration + redirect URI + allowInsecure + fetchGeneration.
 */
export async function getIdentraClient(
  runtime: IdentraSsoRuntimeConfig,
  options: {
    portalOrigin: string
    allowInsecureEnv?: string | boolean
    cfEnv?: Record<string, unknown>
    fetchOverride?: IdentraFetchLike
  },
): Promise<IdentraClient> {
  const { redirectUri } = identraSsoEndpoints(options.portalOrigin)
  const clientAuthMethod = runtime.clientSecret
    ? ('client_secret_basic' as const)
    : ('none' as const)
  const allowInsecureRequests = shouldAllowInsecureIdentraRequests(
    [runtime.issuerUrl, redirectUri],
    options.allowInsecureEnv,
  )

  if (options.fetchOverride) {
    const safeFetchOverride = normalizeIdentraCustomFetch(options.fetchOverride)
    return new IdentraClient({
      issuer: runtime.issuerUrl,
      clientId: runtime.clientId,
      ...(runtime.clientSecret ? { clientSecret: runtime.clientSecret } : {}),
      clientAuthMethod,
      redirectUri,
      defaultAssurancePolicy: { requireEmailVerified: true },
      ...(runtime.webhookSecrets.length > 0
        ? { webhookSecret: runtime.webhookSecrets }
        : {}),
      clockToleranceSeconds: DEFAULT_CLOCK_TOLERANCE_SECONDS,
      allowInsecureRequests,
      ...(safeFetchOverride ? { fetch: safeFetchOverride } : {}),
    })
  }

  const { fetchFn, bindingKey, fetchCacheKey } = resolveIdentraFetch(
    options.cfEnv,
  )
  const fingerprint = await sha256Hex(
    JSON.stringify([
      runtime.issuerUrl,
      runtime.clientId,
      runtime.clientSecret,
      clientAuthMethod,
      runtime.webhookSecrets.join(','),
      redirectUri,
      allowInsecureRequests,
      fetchCacheKey,
    ]),
  )

  let cache = defaultClientCache
  if (bindingKey) {
    let bindingMap = serviceBindingClientCache.get(bindingKey)
    if (!bindingMap) {
      bindingMap = new Map<string, IdentraClient>()
      serviceBindingClientCache.set(bindingKey, bindingMap)
    }
    cache = bindingMap
  }

  const cached = cache.get(fingerprint)
  if (cached) return cached

  const safeFetch = normalizeIdentraCustomFetch(fetchFn)
  const client = new IdentraClient({
    issuer: runtime.issuerUrl,
    clientId: runtime.clientId,
    ...(runtime.clientSecret ? { clientSecret: runtime.clientSecret } : {}),
    clientAuthMethod,
    redirectUri,
    defaultAssurancePolicy: { requireEmailVerified: true },
    ...(runtime.webhookSecrets.length > 0
      ? { webhookSecret: runtime.webhookSecrets }
      : {}),
    clockToleranceSeconds: DEFAULT_CLOCK_TOLERANCE_SECONDS,
    allowInsecureRequests,
    ...(safeFetch ? { fetch: safeFetch } : {}),
  })

  setBoundedCache(cache, fingerprint, client)
  return client
}

function isAuthLoopPath(pathname: string): boolean {
  const lower = pathname.toLowerCase()
  for (const prefix of AUTH_LOOP_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

/**
 * Sanitizes a return destination using `@uniiem/identra/oidc` `sanitizeReturnTo`
 * and blocks auth-loop paths so users are never redirected back into auth screens.
 */
export function sanitizeIdentraReturnTo(
  raw: unknown,
  portalOrigin: string,
  defaultPath = '/workspace',
): string {
  const candidate =
    typeof raw === 'string'
      ? raw
      : Array.isArray(raw) && typeof raw[0] === 'string'
        ? raw[0]
        : undefined
  const allowedOrigin = (() => {
    try {
      return new URL(portalOrigin).origin
    } catch {
      return trimTrailingSlashes(portalOrigin.trim())
    }
  })()
  const sanitized = sanitizeReturnTo(candidate, {
    defaultPath,
    allowedOrigins: allowedOrigin ? [allowedOrigin] : [],
  })

  let relativePath = sanitized
  if (/^https?:\/\//i.test(sanitized)) {
    try {
      const parsed = new URL(sanitized)
      if (parsed.origin !== allowedOrigin) return defaultPath
      relativePath = `${parsed.pathname}${parsed.search}${parsed.hash}`
    } catch {
      return defaultPath
    }
  }

  if (!relativePath.startsWith('/') || relativePath.startsWith('//')) {
    return defaultPath
  }

  try {
    const parsed = new URL(relativePath, 'https://portal.invalid')
    if (parsed.origin !== 'https://portal.invalid') return defaultPath
    if (isAuthLoopPath(parsed.pathname)) return defaultPath
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return defaultPath
  }
}

export function appendQueryBeforeHash(
  path: string,
  key: string,
  value: string,
): string {
  try {
    const parsed = new URL(path, 'https://portal.invalid')
    parsed.searchParams.set(key, value)
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    const hashIdx = path.indexOf('#')
    const base = hashIdx === -1 ? path : path.slice(0, hashIdx)
    const hash = hashIdx === -1 ? '' : path.slice(hashIdx)
    const sep = base.includes('?') ? '&' : '?'
    return `${base}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`
  }
}

/**
 * Builds a `/signin?identra_error=...` redirect URL that preserves a sanitized
 * non-default `returnTo` destination as the encoded `next` query parameter.
 */
export function buildIdentraSigninErrorRedirect(
  code: IdentraErrorCode,
  sanitizedReturnTo?: string | null,
): string {
  const params = new URLSearchParams()
  params.set('identra_error', code)
  if (
    sanitizedReturnTo &&
    sanitizedReturnTo.startsWith('/') &&
    !sanitizedReturnTo.startsWith('//') &&
    sanitizedReturnTo !== '/workspace'
  ) {
    params.set('next', sanitizedReturnTo)
  }
  return `/signin?${params.toString()}`
}

export async function signIdentraTxBinding(
  secret: string,
  state: string,
  purpose: IdentraAuthTxPurpose,
): Promise<string> {
  const cryptoHelper = await createEmailCodeCrypto(secret)
  const mac = await cryptoHelper.mac(['identra-tx-bind', 'v1', purpose, state])
  return `${purpose}.${state}.${mac}`
}

export type IdentraTxBindingVerification =
  | { status: 'valid'; purpose: IdentraAuthTxPurpose }
  | { status: 'missing' }
  | { status: 'mismatch' }
  | { status: 'invalid' }

export async function verifyIdentraTxBinding(
  secret: string,
  rawCookie: string | undefined,
  expectedState: string,
): Promise<IdentraTxBindingVerification> {
  if (!rawCookie) return { status: 'missing' }
  if (rawCookie.length > MAX_TX_BINDING_COOKIE_LENGTH || !expectedState) {
    return { status: 'invalid' }
  }
  const firstDot = rawCookie.indexOf('.')
  const lastDot = rawCookie.lastIndexOf('.')
  if (
    firstDot <= 0 ||
    lastDot <= firstDot + 1 ||
    lastDot >= rawCookie.length - 1
  ) {
    return { status: 'invalid' }
  }
  const purpose = rawCookie.slice(0, firstDot)
  const cookieState = rawCookie.slice(firstDot + 1, lastDot)
  const macHex = rawCookie.slice(lastDot + 1)
  if (!isIdentraAuthTxPurpose(purpose) || !/^[0-9a-f]{64}$/.test(macHex)) {
    return { status: 'invalid' }
  }
  let expectedMac: string
  try {
    const cryptoHelper = await createEmailCodeCrypto(secret)
    expectedMac = await cryptoHelper.mac([
      'identra-tx-bind',
      'v1',
      purpose,
      cookieState,
    ])
  } catch {
    return { status: 'invalid' }
  }
  if (!constantTimeEqualStrings(macHex, expectedMac)) {
    return { status: 'invalid' }
  }
  if (!constantTimeEqualStrings(cookieState, expectedState)) {
    return { status: 'mismatch' }
  }
  return { status: 'valid', purpose }
}

export async function setIdentraTxBindingCookie(
  event: H3Event,
  secret: string,
  input: {
    state: string
    purpose: IdentraAuthTxPurpose
    maxAgeSeconds: number
  },
): Promise<void> {
  const value = await signIdentraTxBinding(secret, input.state, input.purpose)
  setCookie(event, IDENTRA_TX_BINDING_COOKIE, value, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: Math.max(1, Math.trunc(input.maxAgeSeconds)),
  })
}

export function clearIdentraTxBindingCookie(event: H3Event): void {
  setCookie(event, IDENTRA_TX_BINDING_COOKIE, '', {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  })
}

function sanitizeDisplayName(
  rawName: string | null | undefined,
  email: string,
): string {
  const cleaned = (rawName ?? '')
    .split('')
    .filter((ch) => {
      const code = ch.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .trim()
    .slice(0, 80)
  if (cleaned) return cleaned
  const localPart = email.split('@')[0]?.trim().slice(0, 80)
  return localPart || email.slice(0, 80)
}

function sanitizeInitialAvatarUrl(
  rawUrl: string | null | undefined,
): string | null {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed || trimmed.length > 2048) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Creates a brand-new verified ChronoFrame Cloud user with signup offer metadata.
 * Triggers `platform_new_account_onboarding` SQL trigger and never grants admin roles.
 */
export async function createIdentraPlatformUser(
  db: PlatformD1,
  input: {
    email: string
    name?: string | null
    image?: string | null
    nowMs?: number
  },
): Promise<{ id: number; email: string; name: string; image: string | null }> {
  const normalizedEmail = input.email.trim().toLowerCase()
  const registeredAt = input.nowMs ?? Date.now()
  const signupOffer = await signupOfferForRegistration(db, registeredAt)
  const name = sanitizeDisplayName(input.name, normalizedEmail)
  const image = sanitizeInitialAvatarUrl(input.image)
  const row = await db
    .prepare(
      'INSERT INTO platform_users(email,name,email_verified,image,created_at,updated_at,signup_offer) VALUES(?,?,1,?,?,?,?) RETURNING id,email,name,image',
    )
    .bind(normalizedEmail, name, image, registeredAt, registeredAt, signupOffer)
    .first<{ id: number; email: string; name: string; image: string | null }>()
  if (!row) {
    throw new IdentraRouteError(
      503,
      'callback_failed',
      'Unable to create account',
    )
  }
  return row
}

function extractBetterAuthErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const err = error as {
    body?: { code?: unknown }
    data?: { code?: unknown }
    code?: unknown
  }
  if (typeof err.body?.code === 'string') return err.body.code
  if (typeof err.data?.code === 'string') return err.data.code
  if (typeof err.code === 'string') return err.code
  return ''
}

function parseOptionalTimestampMs(
  value: string | number | Date | null | undefined,
): number | null {
  if (value === null || value === undefined) return null
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === 'number'
        ? value
        : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Checks whether a persisted `grant.revoked` fence invalidates an authorization
 * initiated at `initiatedAt` (strictly comparing initiation time, never provider
 * `authTime`, so post-revocation re-consent that reuses an IdP session succeeds).
 */
export function isIdentraGrantRevokedForInitiation(
  grantRevokedAtMs: number | null,
  initiatedAt: string | number | Date | null | undefined,
): boolean {
  if (grantRevokedAtMs === null) return false
  const initiatedAtMs = parseOptionalTimestampMs(initiatedAt)
  if (initiatedAtMs === null) return true
  return initiatedAtMs <= grantRevokedAtMs
}

/**
 * Mints a Better Auth session through `ctx.internalAdapter.createSession` (running
 * all ChronoFrame `databaseHooks.session.create` checks & default workspace provisioning),
 * records `identra_session_meta`, verifies link status and subject/SID revocation fences,
 * and sets the signed `__Host-chronoframe-auth` cookie.
 */
export async function mintIdentraPlatformSession(
  event: H3Event,
  auth: ReturnType<typeof createAccountAuth>,
  db: PlatformD1,
  input: {
    userId: number
    issuer: string
    subject: string
    identraSid?: string | null
    authTime?: number | null
    issuedAt?: number | null
    initiatedAt?: string | number | Date | null
    acr?: string | null
    amr?: readonly string[] | null
    securityVersion?: number
    idTokenHint?: string | null
    idTokenHintEnc?: string | null
    encryptionSecret: string
  },
): Promise<{ sessionId: number; sessionToken: string }> {
  const ctx = await auth.$context
  const ipAddress = getHeader(event, 'cf-connecting-ip') || null
  const userAgent = getHeader(event, 'user-agent') || null

  let createdSession: { id: string; token: string }
  try {
    createdSession = await ctx.internalAdapter.createSession(
      String(input.userId),
      false,
      {
        ipAddress: ipAddress ?? '',
        userAgent: userAgent ?? '',
      },
    )
  } catch (error) {
    const code = extractBetterAuthErrorCode(error)
    if (code === 'ACCOUNT_SUSPENDED') {
      throw new IdentraRouteError(
        403,
        'account_suspended',
        'Account is suspended',
      )
    }
    if (code === 'ACCOUNT_DELETED') {
      throw new IdentraRouteError(403, 'account_deleted', 'Account is deleted')
    }
    throw error
  }

  let idTokenHintEnc = input.idTokenHintEnc ?? ''
  if (!idTokenHintEnc && input.idTokenHint) {
    const cipher = await identraSecretCipher(input.encryptionSecret)
    idTokenHintEnc = await cipher.encrypt(input.idTokenHint)
  }

  const cleanupMintedSession = async () => {
    const sessionId = Number(createdSession.id)
    await db
      .batch([
        db
          .prepare('DELETE FROM platform_auth_sessions WHERE id=?')
          .bind(sessionId),
        db
          .prepare('DELETE FROM identra_session_meta WHERE session_id=?')
          .bind(sessionId),
      ])
      .catch(() => undefined)
  }

  try {
    await insertIdentraSessionMeta(db, {
      sessionId: createdSession.id,
      issuer: input.issuer,
      subject: input.subject,
      identraSid: input.identraSid ?? null,
      authTime: input.authTime ?? null,
      acr: input.acr ?? null,
      amr: input.amr ?? [],
      securityVersion: input.securityVersion ?? 0,
      idTokenHintEnc,
    })
  } catch (error) {
    await cleanupMintedSession()
    throw error
  }

  // Re-check the identity link AND persisted subject/SID revocation fences AFTER
  // inserting session + meta (paired with fence/status-before-revocation writes
  // in webhook/backchannel-logout/reconcile) so a concurrent freeze, unlink,
  // user.sessions_revoked, session.revoked, or back-channel logout cannot leave
  // a usable authenticated session behind.
  const [activeLink, fence] = await Promise.all([
    getIdentraIdentityLinkBySubject(db, input.issuer, input.subject),
    getIdentraRevocationFence(
      db,
      input.issuer,
      input.subject,
      input.identraSid ?? null,
    ),
  ])
  if (
    !activeLink ||
    activeLink.userId !== input.userId ||
    activeLink.status !== 'active'
  ) {
    await cleanupMintedSession()
    if (activeLink?.status === 'frozen') {
      throw new IdentraRouteError(403, 'account_frozen', 'Account is frozen')
    }
    throw new IdentraRouteError(
      403,
      'account_revoked',
      'Account link is no longer active',
    )
  }

  const incomingVersion =
    input.securityVersion !== undefined
      ? Math.max(0, Math.trunc(input.securityVersion))
      : 0
  const initiatedAtMs = parseOptionalTimestampMs(input.initiatedAt)
  const tokenTimeMs =
    input.authTime != null && Number.isFinite(input.authTime)
      ? Math.trunc(input.authTime * 1000)
      : input.issuedAt != null && Number.isFinite(input.issuedAt)
        ? Math.trunc(input.issuedAt * 1000)
        : null

  let revokedByFence =
    fence.sidRevoked ||
    isIdentraGrantRevokedForInitiation(fence.grantRevokedAtMs, initiatedAtMs)
  if (
    !revokedByFence &&
    fence.minSecurityVersion !== null &&
    fence.minSecurityVersion > 0
  ) {
    if (incomingVersion > 0) {
      if (incomingVersion < fence.minSecurityVersion) {
        revokedByFence = true
      }
    } else if (fence.versionRevokedAtMs !== null) {
      // Absent securityVersion defaults to 0: still fence identities initiated
      // before/at the revocation while permitting fresh post-revocation logins.
      if (initiatedAtMs !== null) {
        if (initiatedAtMs <= fence.versionRevokedAtMs) {
          revokedByFence = true
        }
      } else if (tokenTimeMs !== null) {
        if (tokenTimeMs <= fence.versionRevokedAtMs) {
          revokedByFence = true
        }
      } else {
        revokedByFence = true
      }
    }
  }
  if (
    !revokedByFence &&
    (fence.subjectProviderCutoffMs !== null ||
      fence.subjectServerRevokedAtMs !== null)
  ) {
    if (initiatedAtMs !== null) {
      if (
        (fence.subjectServerRevokedAtMs !== null &&
          initiatedAtMs <= fence.subjectServerRevokedAtMs) ||
        (tokenTimeMs !== null &&
          fence.subjectProviderCutoffMs !== null &&
          tokenTimeMs < fence.subjectProviderCutoffMs)
      ) {
        revokedByFence = true
      }
    } else if (tokenTimeMs !== null) {
      if (
        (fence.subjectProviderCutoffMs !== null &&
          tokenTimeMs <= fence.subjectProviderCutoffMs) ||
        (fence.subjectServerRevokedAtMs !== null &&
          tokenTimeMs <= fence.subjectServerRevokedAtMs)
      ) {
        revokedByFence = true
      }
    } else {
      revokedByFence = true
    }
  }

  if (revokedByFence) {
    await cleanupMintedSession()
    throw new IdentraRouteError(
      403,
      'account_revoked',
      'Session has been revoked',
    )
  }

  const cookieName = ctx.authCookies.sessionToken.name
  const attrs = ctx.authCookies.sessionToken.attributes
  const signature = await makeSignature(createdSession.token, ctx.secret)
  const maxAge =
    typeof attrs.maxAge === 'number'
      ? attrs.maxAge
      : ctx.sessionConfig.expiresIn
  const isHostPrefixed = cookieName.startsWith('__Host-')
  const isSecurePrefixed = isHostPrefixed || cookieName.startsWith('__Secure-')

  setCookie(event, cookieName, `${createdSession.token}.${signature}`, {
    httpOnly: attrs.httpOnly ?? true,
    secure: isSecurePrefixed ? true : (attrs.secure ?? true),
    sameSite: (attrs.sameSite as 'lax' | 'strict' | 'none') ?? 'lax',
    path: isHostPrefixed ? '/' : (attrs.path ?? '/'),
    maxAge,
  })

  return {
    sessionId: Number(createdSession.id),
    sessionToken: createdSession.token,
  }
}

export interface ConflictUserState {
  id: number
  email: string
  suspended: boolean
  deleted: boolean
  hasPassword: boolean
  passwordHash: string | null
  hasTotp: boolean
  hasEmailTwoFactor: boolean
  hasRecoveryCodes: boolean
  preferredTwoFactorMethod: 'totp' | 'email' | null
}

export async function loadIdentraConflictUserState(
  db: PlatformD1,
  userId: number,
): Promise<ConflictUserState | null> {
  const row = await db
    .prepare(
      `SELECT u.id, u.email,
              COALESCE(c.suspended, 0) AS suspended,
              CASE WHEN d.user_id IS NOT NULL THEN 1 ELSE 0 END AS deleted
       FROM platform_users u
       LEFT JOIN platform_account_controls c ON c.user_id = u.id
       LEFT JOIN platform_account_deletions d ON d.user_id = u.id
       WHERE u.id = ?`,
    )
    .bind(userId)
    .first<{ id: number; email: string; suspended: number; deleted: number }>()
  if (!row) return null

  const [credential, policy] = await Promise.all([
    db
      .prepare(
        "SELECT password FROM platform_accounts WHERE user_id=? AND provider_id='credential' AND password IS NOT NULL AND password<>'' LIMIT 1",
      )
      .bind(userId)
      .first<{ password: string }>(),
    accountTwoFactorPolicy(db, userId),
  ])

  const hasPassword = Boolean(credential?.password)
  const hasTotp = policy.methods.includes('totp')
  const hasEmailTwoFactor = policy.methods.includes('otp')
  let preferredTwoFactorMethod: 'totp' | 'email' | null = null
  if (hasPassword) {
    if (policy.preferredMethod === 'totp') preferredTwoFactorMethod = 'totp'
    else if (policy.preferredMethod === 'otp')
      preferredTwoFactorMethod = 'email'
    else if (policy.defaultMethod === 'totp') preferredTwoFactorMethod = 'totp'
    else if (policy.defaultMethod === 'otp') preferredTwoFactorMethod = 'email'
  } else if (hasTotp) {
    preferredTwoFactorMethod = 'totp'
  }

  return {
    id: row.id,
    email: row.email,
    suspended: row.suspended === 1,
    deleted: row.deleted === 1,
    hasPassword,
    passwordHash: credential?.password ?? null,
    hasTotp,
    hasEmailTwoFactor,
    hasRecoveryCodes: policy.hasRecoveryCodes,
    preferredTwoFactorMethod,
  }
}

export type OnboardingCodePurpose = 'claim_email' | 'email_2fa'

export function onboardingVerificationIdentifier(
  purpose: OnboardingCodePurpose,
  token: string,
): string {
  return purpose === 'claim_email'
    ? `identra-claim-email:${token}`
    : `identra-claim-2fa:${token}`
}

export async function checkIdentraRateLimit(
  db: PlatformD1,
  secret: string,
  parts: string[],
  maxAttempts: number,
  windowMs = 15 * 60_000,
  nowMs = Date.now(),
): Promise<boolean> {
  const mac = await createEmailCodeCrypto(secret)
  const key = await mac.mac(parts)
  const windowStart = Math.floor(nowMs / windowMs)
  const row = await db
    .prepare(
      `INSERT INTO platform_auth_attempts(key, window_start, attempts) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         attempts = CASE WHEN window_start = excluded.window_start THEN attempts + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING attempts`,
    )
    .bind(key, windowStart)
    .first<{ attempts: number }>()
  return Boolean(row && row.attempts <= maxAttempts)
}

export async function storeOnboardingEmailCode(
  db: PlatformD1,
  secret: string,
  token: string,
  purpose: OnboardingCodePurpose,
  nowMs = Date.now(),
): Promise<string> {
  const cryptoHelper = await createEmailCodeCrypto(secret)
  const code = cryptoHelper.randomCode()
  const hash = await cryptoHelper.mac([
    'identra-onboarding-otp',
    purpose,
    token,
    code,
  ])
  const identifier = onboardingVerificationIdentifier(purpose, token)
  const value = JSON.stringify({ hash, attempts: 0 })
  await db.batch([
    db
      .prepare('DELETE FROM platform_verifications WHERE identifier=?')
      .bind(identifier),
    db
      .prepare(
        'INSERT INTO platform_verifications(identifier,value,expires_at,created_at,updated_at) VALUES(?,?,?,?,?)',
      )
      .bind(identifier, value, nowMs + ONBOARDING_OTP_TTL_MS, nowMs, nowMs),
  ])
  return code
}

export async function verifyOnboardingEmailCode(
  db: PlatformD1,
  secret: string,
  token: string,
  purpose: OnboardingCodePurpose,
  rawCode: string,
  options?: { consume?: boolean; nowMs?: number },
): Promise<boolean> {
  const code = rawCode.trim()
  if (!/^[0-9]{6}$/.test(code)) return false
  const nowMs = options?.nowMs ?? Date.now()
  const identifier = onboardingVerificationIdentifier(purpose, token)
  const row = await db
    .prepare(
      'SELECT id,value,expires_at FROM platform_verifications WHERE identifier=? AND expires_at>? ORDER BY id DESC LIMIT 1',
    )
    .bind(identifier, nowMs)
    .first<{ id: number; value: string; expires_at: number }>()
  if (!row) return false

  let parsed: { hash?: unknown; attempts?: unknown }
  try {
    parsed = JSON.parse(row.value)
  } catch {
    return false
  }
  if (typeof parsed.hash !== 'string') return false
  const attempts =
    typeof parsed.attempts === 'number' && Number.isInteger(parsed.attempts)
      ? parsed.attempts
      : 0
  if (attempts >= ONBOARDING_OTP_MAX_ATTEMPTS) {
    await db
      .prepare('DELETE FROM platform_verifications WHERE id=?')
      .bind(row.id)
      .run()
    return false
  }

  const cryptoHelper = await createEmailCodeCrypto(secret)
  const expected = await cryptoHelper.mac([
    'identra-onboarding-otp',
    purpose,
    token,
    code,
  ])
  const matched = constantTimeEqualStrings(expected, parsed.hash)
  if (!matched) {
    const nextAttempts = attempts + 1
    if (nextAttempts >= ONBOARDING_OTP_MAX_ATTEMPTS) {
      await db
        .prepare('DELETE FROM platform_verifications WHERE id=?')
        .bind(row.id)
        .run()
    } else {
      await db
        .prepare(
          'UPDATE platform_verifications SET value=?,updated_at=? WHERE id=?',
        )
        .bind(
          JSON.stringify({ hash: parsed.hash, attempts: nextAttempts }),
          nowMs,
          row.id,
        )
        .run()
    }
    return false
  }

  if (options?.consume !== false) {
    await db
      .prepare('DELETE FROM platform_verifications WHERE identifier=?')
      .bind(identifier)
      .run()
  }
  return true
}

export async function clearOnboardingEmailCodes(
  db: PlatformD1,
  token: string,
): Promise<void> {
  await db.batch([
    db
      .prepare('DELETE FROM platform_verifications WHERE identifier=?')
      .bind(onboardingVerificationIdentifier('claim_email', token)),
    db
      .prepare('DELETE FROM platform_verifications WHERE identifier=?')
      .bind(onboardingVerificationIdentifier('email_2fa', token)),
  ])
}

/**
 * Safely reads an optional JSON body (returns `{}` when body is empty/absent,
 * handling Cloudflare Workers DELETE streams that Nitro does not forward to H3).
 */
export async function readOptionalIdentraJsonBody(
  event: H3Event,
  limit = 4096,
): Promise<Record<string, unknown>> {
  const contentLength = getHeader(event, 'content-length')
  if (contentLength === '0') return {}
  if (contentLength && Number(contentLength) > limit) {
    throw new IdentraRouteError(
      413,
      'invalid_request',
      'Request body too large',
    )
  }
  const contentType = getHeader(event, 'content-type')
  if (!contentType) return {}
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new IdentraRouteError(400, 'invalid_request', 'Invalid content type')
  }
  const cfReq = event.context.cloudflare?.request as Request | undefined
  if (cfReq && event.method === 'DELETE') {
    if (cfReq.bodyUsed || !cfReq.body) return {}
    return readSiteBody(cfReq.body, limit)
  }
  const stream = getRequestWebStream(event)
  if (!stream) return {}
  return readSiteBody(stream, limit)
}

/**
 * Wraps Identra JSON API routes to guarantee `Cache-Control: no-store`, clean JSON errors
 * (never HTML), and typed `code` preservation without leaking raw provider/internal text.
 */
export function defineIdentraHandler<T>(
  handler: (event: H3Event) => Promise<T>,
): EventHandler<EventHandlerRequest, T> {
  return defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    try {
      return await handler(event)
    } catch (error) {
      setResponseHeader(event, 'Cache-Control', 'no-store')
      if (error instanceof IdentraRouteError) {
        setResponseStatus(event, error.statusCode)
        return {
          statusCode: error.statusCode,
          statusMessage: error.message,
          code: error.code,
          data: { code: error.code },
        } as unknown as T
      }
      const errObj = error as {
        statusCode?: number
        data?: { code?: unknown }
      }
      const rawStatus = errObj?.statusCode
      const messages: Record<number, string> = {
        400: 'Invalid request',
        401: 'Authentication required',
        403: 'Permission denied',
        404: 'Not found',
        405: 'Method not allowed',
        409: 'Conflict',
        410: 'Expired',
        413: 'Request body too large',
        429: 'Too many requests',
        502: 'Upstream error',
        503: 'Service unavailable',
      }
      const statusCode =
        rawStatus && Object.hasOwn(messages, rawStatus) ? rawStatus : 503
      const rawCode = errObj?.data?.code
      const code =
        typeof rawCode === 'string' &&
        (isIdentraErrorCode(rawCode) || EXTRA_PUBLIC_CODES.has(rawCode))
          ? rawCode
          : undefined
      setResponseStatus(event, statusCode)
      return {
        statusCode,
        statusMessage: messages[statusCode],
        ...(code ? { code, data: { code } } : {}),
      } as unknown as T
    }
  }) as EventHandler<EventHandlerRequest, T>
}
