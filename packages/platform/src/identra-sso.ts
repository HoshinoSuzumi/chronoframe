import { IdentraClient } from '@uniiem/identra/oidc'
import {
  IDENTRA_DEFAULT_BUTTON_LABEL,
  identraSecretCipher,
  identraSsoEndpoints,
  isIdentraAuthTxPurpose,
  isIdentraLinkStatus,
  isIdentraSsoMode,
  maskIdentraSecret,
  normalizeIdentraButtonLabel,
  normalizeIdentraIssuerUrl,
  parseIdentraWebhookSecrets,
  shouldAllowInsecureIdentraRequests,
  type IdentraAuthTxPurpose,
  type IdentraLinkStatus,
  type IdentraOnboardingMode,
  type IdentraSsoAdminConfig,
  type IdentraSsoMode,
  type IdentraSsoPublicConfig,
  type IdentraSsoTestResult,
} from '@chronoframe/contracts/identra-sso'
import type { D1Statement, PlatformD1 } from './index.ts'
import { socialLoginProviders } from './social-login.ts'
import { allRows } from './subscriptions.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const PROCESSED_EVENTS_RETENTION_DAYS = 30
const DEFAULT_TEST_TIMEOUT_MS = 8_000

export class IdentraSsoConfigError extends Error {
  status: number
  code: string
  constructor(status: number, message: string, code = 'invalid_request') {
    super(message)
    this.name = 'IdentraSsoConfigError'
    this.status = status
    this.code = code
  }
}

export interface IdentraSsoRuntimeConfig {
  enabled: boolean
  mode: IdentraSsoMode
  issuerUrl: string
  clientId: string
  clientSecret: string
  webhookSecret: string
  webhookSecrets: string[]
  buttonLabel: string
  revision: number
  updatedAt: string | null
  updatedBy: number | null
  isRuntimeConfigured: boolean
}

export interface TestIdentraSsoConnectionInput {
  issuerUrl: string
  clientId?: string
  clientSecret?: string
}

export interface TestIdentraSsoConnectionOptions {
  allowInsecureEnv?: boolean | string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

export interface IdentraAuthTxRecord {
  state: string
  purpose: IdentraAuthTxPurpose
  nonce: string
  codeVerifier: string
  returnTo: string
  initiatorUserId: number | null
  expiresAt: string
  consumedAt: string | null
  createdAt: string
}

export interface IdentraIdentityLinkRecord {
  id: string
  issuer: string
  subject: string
  userId: number
  externalEmail: string | null
  externalEmailVerified: boolean
  externalName: string | null
  externalAvatarUrl: string | null
  status: IdentraLinkStatus
  lastSecurityVersion: number
  linkedAt: string
  updatedAt: string
}

export interface IdentraSessionMetaRecord {
  sessionId: number
  issuer: string
  subject: string
  identraSid: string | null
  authTime: number | null
  acr: string | null
  amr: string[]
  securityVersion: number
  idTokenHintEnc: string
  createdAt: string
}

export interface ActiveIdentraSessionTarget {
  sessionId: number
  userId: number
  subject: string
  identraSid: string | null
  securityVersion: number
}

export interface IdentraPendingOnboardingRecord {
  token: string
  issuer: string
  subject: string
  identraSid: string | null
  externalEmail: string | null
  externalEmailVerified: boolean
  externalName: string | null
  externalAvatarUrl: string | null
  authTime: number | null
  acr: string | null
  amr: string[]
  securityVersion: number
  idTokenHintEnc: string
  mode: IdentraOnboardingMode
  conflictUserId: number | null
  returnTo: string
  initiatedAt: string | null
  expiresAt: string
  consumedAt: string | null
  createdAt: string
}

type ConfigRow = {
  id: string
  enabled: number
  mode: string
  issuer_url: string
  client_id: string
  client_secret_enc: string
  webhook_secret_enc: string
  button_label: string
  revision: number
  updated_at: string
  updated_by: number | null
}

type AuthTxRow = {
  state: string
  purpose: string
  nonce: string
  code_verifier: string
  return_to: string
  initiator_user_id: number | null
  expires_at: string
  consumed_at: string | null
  created_at: string
}

type IdentityLinkRow = {
  id: string
  issuer: string
  subject: string
  user_id: number
  external_email: string | null
  external_email_verified: number
  external_name: string | null
  external_avatar_url: string | null
  status: string
  last_security_version: number
  linked_at: string
  updated_at: string
}

type SessionMetaRow = {
  session_id: number
  issuer: string
  subject: string
  identra_sid: string | null
  auth_time: number | null
  acr: string | null
  amr_json: string | null
  security_version: number
  id_token_hint_enc: string
  created_at: string
}

type PendingOnboardingRow = {
  token: string
  issuer: string
  subject: string
  identra_sid: string | null
  external_email: string | null
  external_email_verified: number
  external_name: string | null
  external_avatar_url: string | null
  auth_time: number | null
  acr: string | null
  amr_json: string | null
  security_version: number
  id_token_hint_enc: string
  mode: string
  conflict_user_id: number | null
  return_to: string
  initiated_at: string | null
  expires_at: string
  consumed_at: string | null
  created_at: string
}

function disabledRuntimeConfig(): IdentraSsoRuntimeConfig {
  return {
    enabled: false,
    mode: 'optional',
    issuerUrl: '',
    clientId: '',
    clientSecret: '',
    webhookSecret: '',
    webhookSecrets: [],
    buttonLabel: IDENTRA_DEFAULT_BUTTON_LABEL,
    revision: 1,
    updatedAt: null,
    updatedBy: null,
    isRuntimeConfigured: false,
  }
}

function hasControlChars(value: string, allowNewlines = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (allowNewlines && (code === 10 || code === 13)) continue
    if (code < 32 || code === 127) return true
  }
  return false
}

function toIsoString(value?: string | number | Date): string {
  const date =
    value === undefined
      ? new Date()
      : value instanceof Date
        ? value
        : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new IdentraSsoConfigError(400, 'Invalid timestamp value')
  }
  return date.toISOString()
}

function toPositiveInt(value: number | string): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function parseAmrJson(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function serializeAmr(amr?: readonly string[] | null): string | null {
  if (!amr || amr.length === 0) return null
  return JSON.stringify([...amr])
}

function generateOnboardingToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  const raw = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_')
  let end = raw.length
  while (end > 0 && raw.charCodeAt(end - 1) === 61) {
    end -= 1
  }
  const encoded = end === raw.length ? raw : raw.slice(0, end)
  return `ob_${encoded}`
}

function mapAuthTxRow(row: AuthTxRow): IdentraAuthTxRecord {
  return {
    state: row.state,
    purpose: isIdentraAuthTxPurpose(row.purpose) ? row.purpose : 'login',
    nonce: row.nonce,
    codeVerifier: row.code_verifier,
    returnTo: row.return_to,
    initiatorUserId: row.initiator_user_id,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  }
}

function mapIdentityLinkRow(row: IdentityLinkRow): IdentraIdentityLinkRecord {
  return {
    id: row.id,
    issuer: row.issuer,
    subject: row.subject,
    userId: row.user_id,
    externalEmail: row.external_email,
    externalEmailVerified: row.external_email_verified === 1,
    externalName: row.external_name,
    externalAvatarUrl: row.external_avatar_url,
    status: isIdentraLinkStatus(row.status) ? row.status : 'revoked',
    lastSecurityVersion: row.last_security_version,
    linkedAt: row.linked_at,
    updatedAt: row.updated_at,
  }
}

function mapSessionMetaRow(row: SessionMetaRow): IdentraSessionMetaRecord {
  return {
    sessionId: row.session_id,
    issuer: row.issuer,
    subject: row.subject,
    identraSid: row.identra_sid,
    authTime: row.auth_time,
    acr: row.acr,
    amr: parseAmrJson(row.amr_json),
    securityVersion: row.security_version,
    idTokenHintEnc: row.id_token_hint_enc,
    createdAt: row.created_at,
  }
}

function mapPendingOnboardingRow(
  row: PendingOnboardingRow,
): IdentraPendingOnboardingRecord {
  return {
    token: row.token,
    issuer: row.issuer,
    subject: row.subject,
    identraSid: row.identra_sid,
    externalEmail: row.external_email,
    externalEmailVerified: row.external_email_verified === 1,
    externalName: row.external_name,
    externalAvatarUrl: row.external_avatar_url,
    authTime: row.auth_time,
    acr: row.acr,
    amr: parseAmrJson(row.amr_json),
    securityVersion: row.security_version,
    idTokenHintEnc: row.id_token_hint_enc,
    mode: row.mode === 'claim' ? 'claim' : 'claim',
    conflictUserId: row.conflict_user_id,
    returnTo: row.return_to,
    initiatedAt: row.initiated_at ?? null,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  }
}

async function configRow(db: PlatformD1): Promise<ConfigRow | null> {
  return db
    .prepare(
      "SELECT id,enabled,mode,issuer_url,client_id,client_secret_enc,webhook_secret_enc,button_label,revision,updated_at,updated_by FROM identra_sso_config WHERE id='default'",
    )
    .first<ConfigRow>()
}

/**
 * Loads and decrypts runtime Identra SSO configuration from D1.
 * Fails closed to a disabled config if the table is missing, corrupt, or unreadable.
 */
export async function identraSsoRuntimeConfig(
  db: PlatformD1,
  encryptionSecret: string,
): Promise<IdentraSsoRuntimeConfig> {
  let row: ConfigRow | null
  try {
    row = await configRow(db)
  } catch {
    return disabledRuntimeConfig()
  }
  if (!row) return disabledRuntimeConfig()

  let issuerUrl = ''
  if (row.issuer_url.trim()) {
    try {
      issuerUrl = normalizeIdentraIssuerUrl(row.issuer_url)
    } catch {
      return disabledRuntimeConfig()
    }
  }
  const clientId = row.client_id.trim()
  const mode: IdentraSsoMode = isIdentraSsoMode(row.mode)
    ? row.mode
    : 'optional'
  const buttonLabel = normalizeIdentraButtonLabel(row.button_label)

  let clientSecret = ''
  let webhookSecret = ''
  if (row.client_secret_enc || row.webhook_secret_enc) {
    try {
      const cipher = await identraSecretCipher(encryptionSecret)
      if (row.client_secret_enc) {
        clientSecret = (await cipher.decrypt(row.client_secret_enc)).trim()
      }
      if (row.webhook_secret_enc) {
        webhookSecret = await cipher.decrypt(row.webhook_secret_enc)
      }
    } catch {
      // Unreadable secrets must fail closed and disable Identra SSO cleanly.
      return disabledRuntimeConfig()
    }
  }

  const isRuntimeConfigured =
    row.enabled === 1 &&
    /^https?:\/\//i.test(issuerUrl) &&
    Boolean(clientId) &&
    Boolean(clientSecret)

  return {
    enabled: isRuntimeConfigured,
    mode,
    issuerUrl,
    clientId,
    clientSecret,
    webhookSecret,
    webhookSecrets: parseIdentraWebhookSecrets(webhookSecret),
    buttonLabel,
    revision: row.revision,
    updatedAt: row.updated_at || null,
    updatedBy: row.updated_by,
    isRuntimeConfigured,
  }
}

export async function identraSsoPublicConfig(
  db: PlatformD1,
  encryptionSecret: string,
): Promise<IdentraSsoPublicConfig> {
  const runtime = await identraSsoRuntimeConfig(db, encryptionSecret)
  return {
    enabled: runtime.isRuntimeConfigured,
    mode: runtime.isRuntimeConfigured ? runtime.mode : 'optional',
    buttonLabel: runtime.buttonLabel,
  }
}

/**
 * Returns admin-facing Identra SSO configuration with masked secrets and computed callback URLs.
 * Never returns plaintext or ciphertext secrets.
 */
export async function identraSsoAdminConfig(
  db: PlatformD1,
  encryptionSecret: string,
  portalOrigin: string,
): Promise<IdentraSsoAdminConfig> {
  const endpoints = identraSsoEndpoints(portalOrigin)
  let row: ConfigRow | null = null
  try {
    row = await configRow(db)
  } catch {
    row = null
  }
  if (!row) {
    return {
      enabled: false,
      mode: 'optional',
      issuerUrl: '',
      clientId: '',
      hasClientSecret: false,
      clientSecretMasked: '',
      hasWebhookSecret: false,
      webhookSecretMasked: '',
      buttonLabel: IDENTRA_DEFAULT_BUTTON_LABEL,
      ...endpoints,
      revision: 1,
      updatedAt: null,
      updatedBy: null,
    }
  }

  const hasClientSecret = Boolean(row.client_secret_enc)
  const hasWebhookSecret = Boolean(row.webhook_secret_enc)
  let clientSecretMasked = ''
  let webhookSecretMasked = ''

  if (hasClientSecret || hasWebhookSecret) {
    try {
      const cipher = await identraSecretCipher(encryptionSecret)
      if (hasClientSecret) {
        clientSecretMasked = maskIdentraSecret(
          await cipher.decrypt(row.client_secret_enc),
        )
      }
      if (hasWebhookSecret) {
        const secrets = parseIdentraWebhookSecrets(
          await cipher.decrypt(row.webhook_secret_enc),
        )
        webhookSecretMasked =
          secrets.length > 0 ? maskIdentraSecret(secrets[0]) : ''
      }
    } catch {
      if (hasClientSecret) clientSecretMasked = '••••'
      if (hasWebhookSecret) webhookSecretMasked = '••••'
    }
  }

  return {
    enabled: row.enabled === 1,
    mode: isIdentraSsoMode(row.mode) ? row.mode : 'optional',
    issuerUrl: row.issuer_url,
    clientId: row.client_id,
    hasClientSecret,
    clientSecretMasked,
    hasWebhookSecret,
    webhookSecretMasked,
    buttonLabel: normalizeIdentraButtonLabel(row.button_label),
    ...endpoints,
    revision: row.revision,
    updatedAt: row.updated_at || null,
    updatedBy: row.updated_by,
  }
}

/**
 * Root-only revision-fenced update of singleton `identra_sso_config` with atomic redacted audit logging.
 */
export async function saveIdentraSsoConfig(
  db: PlatformD1,
  encryptionSecret: string,
  actor: { userId: number; role: string },
  input: Record<string, unknown>,
  portalOrigin: string,
): Promise<IdentraSsoAdminConfig> {
  if (actor.role !== 'root') {
    throw new IdentraSsoConfigError(
      403,
      'Root administrator required',
      'forbidden',
    )
  }

  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    typeof input.enabled !== 'boolean' ||
    !isIdentraSsoMode(input.mode) ||
    typeof input.issuerUrl !== 'string' ||
    typeof input.clientId !== 'string' ||
    typeof input.buttonLabel !== 'string' ||
    !Number.isSafeInteger(input.revision) ||
    Number(input.revision) < 1 ||
    typeof input.reason !== 'string' ||
    input.reason.trim().length < 5 ||
    input.reason.length > 500 ||
    (input.clientSecret !== undefined &&
      typeof input.clientSecret !== 'string') ||
    (input.webhookSecret !== undefined &&
      typeof input.webhookSecret !== 'string') ||
    (input.clearClientSecret !== undefined &&
      typeof input.clearClientSecret !== 'boolean') ||
    (input.clearWebhookSecret !== undefined &&
      typeof input.clearWebhookSecret !== 'boolean')
  ) {
    throw new IdentraSsoConfigError(400, 'Invalid Identra SSO configuration')
  }

  const enabled = input.enabled
  const mode = input.mode
  const revision = Number(input.revision)
  const reason = input.reason.trim()
  const rawIssuerUrl = input.issuerUrl.trim()
  const clientId = input.clientId.trim()
  const buttonLabel = normalizeIdentraButtonLabel(input.buttonLabel)

  if (
    rawIssuerUrl.length > 2048 ||
    hasControlChars(rawIssuerUrl) ||
    clientId.length > 512 ||
    hasControlChars(clientId) ||
    buttonLabel.length > 64 ||
    hasControlChars(buttonLabel) ||
    (typeof input.clientSecret === 'string' &&
      (input.clientSecret.length > 4096 ||
        hasControlChars(input.clientSecret))) ||
    (typeof input.webhookSecret === 'string' &&
      (input.webhookSecret.length > 4096 ||
        hasControlChars(input.webhookSecret, true)))
  ) {
    throw new IdentraSsoConfigError(400, 'Invalid Identra SSO configuration')
  }

  let issuerUrl = ''
  if (rawIssuerUrl) {
    try {
      issuerUrl = normalizeIdentraIssuerUrl(rawIssuerUrl)
    } catch {
      throw new IdentraSsoConfigError(400, 'Invalid issuer URL')
    }
  }

  const row = await configRow(db)
  if (!row || row.revision !== revision) {
    throw new IdentraSsoConfigError(
      409,
      'Identra SSO configuration changed; reload and try again',
      'revision_conflict',
    )
  }

  const clearClientSecret = input.clearClientSecret === true
  const clearWebhookSecret = input.clearWebhookSecret === true
  const submittedClientSecret =
    typeof input.clientSecret === 'string' ? input.clientSecret.trim() : ''
  const submittedWebhookSecrets =
    typeof input.webhookSecret === 'string'
      ? parseIdentraWebhookSecrets(input.webhookSecret)
      : []

  let cipher: Awaited<ReturnType<typeof identraSecretCipher>> | undefined
  const getCipher = async () => {
    try {
      cipher ??= await identraSecretCipher(encryptionSecret)
      return cipher
    } catch {
      throw new IdentraSsoConfigError(
        503,
        'Identra secret encryption unavailable',
        'encryption_unavailable',
      )
    }
  }

  let nextClientSecretEnc = row.client_secret_enc
  if (clearClientSecret) {
    nextClientSecretEnc = ''
  } else if (submittedClientSecret) {
    nextClientSecretEnc = await (
      await getCipher()
    ).encrypt(submittedClientSecret)
  } else if (enabled && row.client_secret_enc) {
    // Verify preserved secret is still decryptable before enabling SSO.
    try {
      const decrypted = await (await getCipher()).decrypt(row.client_secret_enc)
      if (!decrypted.trim()) {
        throw new Error('Empty decrypted secret')
      }
    } catch {
      throw new IdentraSsoConfigError(
        400,
        'Stored client secret is unreadable; provide a new client secret',
      )
    }
  }

  let nextWebhookSecretEnc = row.webhook_secret_enc
  if (clearWebhookSecret) {
    nextWebhookSecretEnc = ''
  } else if (submittedWebhookSecrets.length > 0) {
    nextWebhookSecretEnc = await (
      await getCipher()
    ).encrypt(submittedWebhookSecrets.join('\n'))
  } else if (enabled && row.webhook_secret_enc) {
    // Verify preserved webhook secret is still decryptable before enabling SSO.
    try {
      await (await getCipher()).decrypt(row.webhook_secret_enc)
    } catch {
      throw new IdentraSsoConfigError(
        400,
        'Stored webhook secret is unreadable; provide a new webhook secret or clear it',
      )
    }
  }

  if (enabled && (!issuerUrl || !clientId || !nextClientSecretEnc)) {
    throw new IdentraSsoConfigError(
      400,
      'Issuer URL, client ID, and client secret are required when Identra SSO is enabled',
    )
  }

  const updatedAt = new Date().toISOString()
  const auditSnapshot = (snap: {
    enabled: boolean
    mode: string
    issuerUrl: string
    hasClientSecret: boolean
    hasWebhookSecret: boolean
    buttonLabel: string
    revision: number
  }) => JSON.stringify(snap)

  const beforeJson = auditSnapshot({
    enabled: row.enabled === 1,
    mode: row.mode,
    issuerUrl: row.issuer_url,
    hasClientSecret: Boolean(row.client_secret_enc),
    hasWebhookSecret: Boolean(row.webhook_secret_enc),
    buttonLabel: row.button_label,
    revision: row.revision,
  })
  const afterJson = auditSnapshot({
    enabled,
    mode,
    issuerUrl,
    hasClientSecret: Boolean(nextClientSecretEnc),
    hasWebhookSecret: Boolean(nextWebhookSecretEnc),
    buttonLabel,
    revision: row.revision + 1,
  })

  const result = await db.batch([
    db
      .prepare(
        "UPDATE identra_sso_config SET enabled=?,mode=?,issuer_url=?,client_id=?,client_secret_enc=?,webhook_secret_enc=?,button_label=?,revision=revision+1,updated_at=?,updated_by=? WHERE id='default' AND revision=? AND EXISTS(SELECT 1 FROM platform_admin_roles WHERE user_id=? AND role='root')",
      )
      .bind(
        enabled ? 1 : 0,
        mode,
        issuerUrl,
        clientId,
        nextClientSecretEnc,
        nextWebhookSecretEnc,
        buttonLabel,
        updatedAt,
        actor.userId,
        row.revision,
        actor.userId,
      ),
    db
      .prepare(
        'INSERT INTO platform_admin_audit(id,actor_id,action,target,reason,before_json,after_json,created_at) SELECT ?,?,?,?,?,?,?,? WHERE changes()=1',
      )
      .bind(
        crypto.randomUUID(),
        actor.userId,
        'identra-sso-save',
        'default',
        reason,
        beforeJson,
        afterJson,
        Date.now(),
      ),
  ])

  if (!result[0]?.meta.changes) {
    throw new IdentraSsoConfigError(
      409,
      'Identra SSO configuration changed or permission revoked',
      'revision_conflict',
    )
  }

  return identraSsoAdminConfig(db, encryptionSecret, portalOrigin)
}

/**
 * Live connectivity probe via `@uniiem/identra/oidc` discovery + JWKS ES256 key verification.
 */
async function isUsableEs256PublicJwk(item: unknown): Promise<boolean> {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  const jwk = item as Record<string, unknown>
  const useOk = jwk.use === undefined || jwk.use === 'sig'
  const ktyOk = jwk.kty === 'EC'
  const crvOk = jwk.crv === 'P-256'
  const algOk = jwk.alg === undefined || jwk.alg === 'ES256'
  if (!useOk || !ktyOk || !crvOk || !algOk || jwk.d !== undefined) {
    return false
  }
  try {
    await crypto.subtle.importKey(
      'jwk',
      jwk as JsonWebKey,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    return true
  } catch {
    return false
  }
}

export async function testIdentraSsoConnection(
  input: TestIdentraSsoConnectionInput,
  opts?: TestIdentraSsoConnectionOptions,
): Promise<IdentraSsoTestResult> {
  const emptyResult = (
    message: string,
    partial?: Partial<IdentraSsoTestResult>,
  ): IdentraSsoTestResult => ({
    ok: false,
    issuer: null,
    authorizationEndpoint: null,
    tokenEndpoint: null,
    endSessionEndpoint: null,
    jwksUri: null,
    es256KeyCount: 0,
    backchannelLogoutSupported: false,
    ...partial,
    message,
  })

  let issuerUrl = ''
  try {
    issuerUrl = normalizeIdentraIssuerUrl(input.issuerUrl ?? '')
  } catch {
    return emptyResult('Valid issuer URL is required')
  }
  if (!issuerUrl) {
    return emptyResult('Valid issuer URL is required')
  }

  const allowInsecureRequests = shouldAllowInsecureIdentraRequests(
    [issuerUrl],
    opts?.allowInsecureEnv,
  )
  if (new URL(issuerUrl).protocol === 'http:' && !allowInsecureRequests) {
    return emptyResult(
      'Insecure HTTP issuer URL is only allowed for loopback hosts or when IDENTRA_ALLOW_INSECURE_HTTP=true',
    )
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS
  const clientId = input.clientId?.trim() || 'connectivity-probe'
  const clientSecret = input.clientSecret?.trim() || undefined
  const customFetch = opts?.fetch
  // Wrap non-global custom fetch so `IdentraClient`/`DiscoveryCache` invoking
  // `this.customFetch(...)` never triggers `Illegal invocation` on strict-`this`
  // fetch implementations (e.g. Cloudflare Workers `workerd`).
  const safeFetch: typeof globalThis.fetch | undefined =
    customFetch && customFetch !== globalThis.fetch
      ? (fetchInput, init) => customFetch(fetchInput, init)
      : undefined

  let discoveredIssuer = issuerUrl
  let authorizationEndpoint: string | null = null
  let tokenEndpoint: string | null = null
  let endSessionEndpoint: string | null = null
  let jwksUri: string | null = null
  let backchannelLogoutSupported = false

  try {
    const client = new IdentraClient({
      issuer: issuerUrl,
      clientId,
      ...(clientSecret
        ? { clientSecret, clientAuthMethod: 'client_secret_basic' as const }
        : { clientAuthMethod: 'none' as const }),
      redirectUri: 'https://chronoframe.invalid/api/auth/identra/callback',
      allowInsecureRequests,
      timeoutMs,
      ...(safeFetch ? { fetch: safeFetch } : {}),
    })
    const metadata = await client.discover({ forceRefresh: true })
    if (typeof metadata.issuer === 'string' && metadata.issuer.trim()) {
      discoveredIssuer = metadata.issuer.trim()
    }
    authorizationEndpoint =
      typeof metadata.authorization_endpoint === 'string'
        ? metadata.authorization_endpoint
        : null
    tokenEndpoint =
      typeof metadata.token_endpoint === 'string'
        ? metadata.token_endpoint
        : null
    endSessionEndpoint =
      typeof metadata.end_session_endpoint === 'string'
        ? metadata.end_session_endpoint
        : null
    jwksUri =
      typeof metadata.jwks_uri === 'string' ? metadata.jwks_uri.trim() : null
    backchannelLogoutSupported = metadata.backchannel_logout_supported === true
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'OIDC discovery failed'
    return emptyResult(message, { issuer: discoveredIssuer })
  }

  if (!authorizationEndpoint || !tokenEndpoint) {
    return emptyResult(
      'OIDC discovery is missing required authorization or token endpoints',
      {
        issuer: discoveredIssuer,
        authorizationEndpoint,
        tokenEndpoint,
        endSessionEndpoint,
        jwksUri,
        backchannelLogoutSupported,
      },
    )
  }

  if (!jwksUri) {
    return emptyResult('OIDC discovery did not return a jwks_uri', {
      issuer: discoveredIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint,
      backchannelLogoutSupported,
    })
  }

  let parsedJwks: URL
  try {
    parsedJwks = new URL(jwksUri)
  } catch {
    return emptyResult('OIDC discovery returned an invalid jwks_uri', {
      issuer: discoveredIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint,
      jwksUri,
      backchannelLogoutSupported,
    })
  }
  if (
    (parsedJwks.protocol !== 'https:' && parsedJwks.protocol !== 'http:') ||
    parsedJwks.username ||
    parsedJwks.password
  ) {
    return emptyResult('JWKS URI protocol or credentials are not allowed', {
      issuer: discoveredIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint,
      jwksUri,
      backchannelLogoutSupported,
    })
  }
  if (
    parsedJwks.protocol === 'http:' &&
    !shouldAllowInsecureIdentraRequests([jwksUri], opts?.allowInsecureEnv)
  ) {
    return emptyResult('JWKS URI uses insecure HTTP for a non-loopback host', {
      issuer: discoveredIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint,
      jwksUri,
      backchannelLogoutSupported,
    })
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const jwksInit: RequestInit = {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    }
    const response = await (safeFetch
      ? safeFetch(jwksUri, jwksInit)
      : globalThis.fetch(jwksUri, jwksInit))
    if (!response.ok) {
      return emptyResult(`JWKS endpoint returned HTTP ${response.status}`, {
        issuer: discoveredIssuer,
        authorizationEndpoint,
        tokenEndpoint,
        endSessionEndpoint,
        jwksUri,
        backchannelLogoutSupported,
      })
    }
    const payload = (await response.json()) as { keys?: unknown }
    if (!payload || !Array.isArray(payload.keys)) {
      return emptyResult('JWKS response does not contain a keys array', {
        issuer: discoveredIssuer,
        authorizationEndpoint,
        tokenEndpoint,
        endSessionEndpoint,
        jwksUri,
        backchannelLogoutSupported,
      })
    }
    const usableEs256Keys = await Promise.all(
      payload.keys.map((item) => isUsableEs256PublicJwk(item)),
    )
    const es256KeyCount = usableEs256Keys.filter(Boolean).length
    if (es256KeyCount < 1) {
      return emptyResult('No ES256 signing key found in JWKS', {
        issuer: discoveredIssuer,
        authorizationEndpoint,
        tokenEndpoint,
        endSessionEndpoint,
        jwksUri,
        es256KeyCount: 0,
        backchannelLogoutSupported,
      })
    }
    return {
      ok: true,
      issuer: discoveredIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint,
      jwksUri,
      es256KeyCount,
      backchannelLogoutSupported,
      message: 'Connection verified',
    }
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'AbortError'
        ? `JWKS request timed out after ${timeoutMs}ms`
        : error instanceof Error && error.message
          ? error.message
          : 'Failed to fetch JWKS'
    return emptyResult(message, {
      issuer: discoveredIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint,
      jwksUri,
      backchannelLogoutSupported,
    })
  } finally {
    clearTimeout(timer)
  }
}

/* -------------------------------------------------------------------------- */
/* identra_auth_tx CRUD                                                       */
/* -------------------------------------------------------------------------- */

export async function createIdentraAuthTx(
  db: PlatformD1,
  input: {
    state: string
    purpose: IdentraAuthTxPurpose
    nonce: string
    codeVerifier: string
    returnTo?: string
    initiatorUserId?: number | null
    expiresAt: string | number | Date
    createdAt?: string | number | Date
  },
): Promise<void> {
  const createdAt = toIsoString(input.createdAt)
  const expiresAt = toIsoString(input.expiresAt)
  await db
    .prepare(
      'INSERT INTO identra_auth_tx(state,purpose,nonce,code_verifier,return_to,initiator_user_id,expires_at,consumed_at,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)',
    )
    .bind(
      input.state,
      input.purpose,
      input.nonce,
      input.codeVerifier,
      input.returnTo ?? '/workspace',
      input.initiatorUserId ?? null,
      expiresAt,
      createdAt,
    )
    .run()
}

/** Atomically consumes a single-use unexpired OIDC transaction by state. */
export async function consumeIdentraAuthTx(
  db: PlatformD1,
  state: string,
  nowIso?: string | number | Date,
): Promise<IdentraAuthTxRecord | null> {
  if (!state) return null
  const now = toIsoString(nowIso)
  const row = await db
    .prepare(
      'UPDATE identra_auth_tx SET consumed_at=? WHERE state=? AND consumed_at IS NULL AND expires_at>? RETURNING state,purpose,nonce,code_verifier,return_to,initiator_user_id,expires_at,consumed_at,created_at',
    )
    .bind(now, state, now)
    .first<AuthTxRow>()
  return row ? mapAuthTxRow(row) : null
}

/* -------------------------------------------------------------------------- */
/* identra_identity_links CRUD                                                */
/* -------------------------------------------------------------------------- */

export async function getIdentraIdentityLinkBySubject(
  db: PlatformD1,
  issuer: string,
  subject: string,
): Promise<IdentraIdentityLinkRecord | null> {
  const row = await db
    .prepare(
      'SELECT id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at FROM identra_identity_links WHERE issuer=? AND subject=?',
    )
    .bind(issuer, subject)
    .first<IdentityLinkRow>()
  return row ? mapIdentityLinkRow(row) : null
}

export async function getIdentraIdentityLinkByUserId(
  db: PlatformD1,
  issuer: string,
  userId: number,
): Promise<IdentraIdentityLinkRecord | null> {
  const row = await db
    .prepare(
      'SELECT id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at FROM identra_identity_links WHERE issuer=? AND user_id=?',
    )
    .bind(issuer, userId)
    .first<IdentityLinkRow>()
  return row ? mapIdentityLinkRow(row) : null
}

export async function listIdentraIdentityLinksByUserId(
  db: PlatformD1,
  userId: number,
): Promise<IdentraIdentityLinkRecord[]> {
  const rows = await allRows<IdentityLinkRow>(
    db
      .prepare(
        'SELECT id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at FROM identra_identity_links WHERE user_id=? ORDER BY linked_at DESC',
      )
      .bind(userId),
  )
  return rows.map(mapIdentityLinkRow)
}

export async function listIdentraLinksForReconciliation(
  db: PlatformD1,
  issuer: string,
): Promise<IdentraIdentityLinkRecord[]> {
  const rows = await allRows<IdentityLinkRow>(
    db
      .prepare(
        "SELECT id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at FROM identra_identity_links WHERE issuer=? AND status IN ('active','frozen') ORDER BY updated_at ASC",
      )
      .bind(issuer),
  )
  return rows.map(mapIdentityLinkRow)
}

/**
 * Lists `revoked` links for `issuer` that have a persisted `fence:grant` marker,
 * indicating they may have been marked `revoked` by the pre-fix `grant.revoked`
 * webhook handler and should be verified against Identra's live revocation state.
 */
export async function listGrantRevokedIdentraLinksForReconciliation(
  db: PlatformD1,
  issuer: string,
): Promise<IdentraIdentityLinkRecord[]> {
  const revokedLinks = await allRows<IdentityLinkRow>(
    db
      .prepare(
        "SELECT id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at FROM identra_identity_links WHERE issuer=? AND status='revoked' ORDER BY updated_at ASC",
      )
      .bind(issuer),
  )
  if (revokedLinks.length === 0) return []
  const grantFences = await allRows<{ event_id: string }>(
    db
      .prepare(
        "SELECT event_id FROM identra_processed_events WHERE issuer=? AND event_type='fence:grant'",
      )
      .bind(issuer),
  )
  if (grantFences.length === 0) return []
  const fenceIds = new Set(grantFences.map((row) => row.event_id))
  return revokedLinks
    .filter(
      (row) =>
        fenceIds.has(identraGrantRevocationFenceId(row.issuer, row.subject)) ||
        fenceIds.has(`fence:grant:${row.issuer}:${row.subject}`),
    )
    .map(mapIdentityLinkRow)
}

/**
 * Inserts or conditionally updates a link for `(issuer, subject, userId)`.
 * Never reassigns an existing `(issuer, subject)` owned by a different user,
 * and never overwrites a concurrently changed, frozen, or revoked link unless
 * the caller explicitly matches the observed pre-existing `(status, lastSecurityVersion)`.
 */
export async function upsertIdentraIdentityLink(
  db: PlatformD1,
  input: {
    id?: string
    issuer: string
    subject: string
    userId: number
    externalEmail?: string | null
    externalEmailVerified?: boolean
    externalName?: string | null
    externalAvatarUrl?: string | null
    status?: IdentraLinkStatus
    lastSecurityVersion?: number
    expectedExisting?: null | {
      status: IdentraLinkStatus
      lastSecurityVersion: number
    }
    /**
     * When provided, guards the SQL write itself against any persisted
     * `grant.revoked` fence with `processed_at >= grantFenceInitiatedAt`
     * so a pre-revocation authorization cannot create or reactivate a link.
     */
    grantFenceInitiatedAt?: string | number | Date | null
    nowIso?: string | number | Date
  },
): Promise<IdentraIdentityLinkRecord> {
  const now = toIsoString(input.nowIso)
  const id = input.id ?? crypto.randomUUID()
  const status = input.status ?? 'active'
  const securityVersion = Math.max(
    0,
    Math.trunc(input.lastSecurityVersion ?? 0),
  )
  const grantFenceId =
    input.grantFenceInitiatedAt !== undefined &&
    input.grantFenceInitiatedAt !== null
      ? identraGrantRevocationFenceId(input.issuer, input.subject)
      : null
  const grantFenceInitiatedAtIso = grantFenceId
    ? toIsoString(input.grantFenceInitiatedAt!)
    : null
  let row: IdentityLinkRow | null
  try {
    if (input.expectedExisting === null) {
      row = await db
        .prepare(
          `INSERT INTO identra_identity_links (
            id,issuer,subject,user_id,external_email,external_email_verified,
            external_name,external_avatar_url,status,last_security_version,
            linked_at,updated_at
          )
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?
          WHERE (
            ? IS NULL OR NOT EXISTS (
              SELECT 1 FROM identra_processed_events
              WHERE event_id=? AND processed_at>=?
            )
          )
          ON CONFLICT(issuer,subject) DO NOTHING
          RETURNING id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at`,
        )
        .bind(
          id,
          input.issuer,
          input.subject,
          input.userId,
          input.externalEmail ?? null,
          input.externalEmailVerified ? 1 : 0,
          input.externalName ?? null,
          input.externalAvatarUrl ?? null,
          status,
          securityVersion,
          now,
          now,
          grantFenceId,
          grantFenceId,
          grantFenceInitiatedAtIso,
        )
        .first<IdentityLinkRow>()
    } else if (input.expectedExisting !== undefined) {
      const expectedVersion = Math.max(
        0,
        Math.trunc(input.expectedExisting.lastSecurityVersion),
      )
      row = await db
        .prepare(
          `UPDATE identra_identity_links
           SET external_email=?,
               external_email_verified=?,
               external_name=?,
               external_avatar_url=?,
               status=?,
               last_security_version=MAX(last_security_version,?),
               updated_at=?
           WHERE issuer=? AND subject=?
             AND user_id=?
             AND status=?
             AND last_security_version=?
             AND (
               ? IS NULL OR NOT EXISTS (
                 SELECT 1 FROM identra_processed_events
                 WHERE event_id=? AND processed_at>=?
               )
             )
           RETURNING id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at`,
        )
        .bind(
          input.externalEmail ?? null,
          input.externalEmailVerified ? 1 : 0,
          input.externalName ?? null,
          input.externalAvatarUrl ?? null,
          status,
          securityVersion,
          now,
          input.issuer,
          input.subject,
          input.userId,
          input.expectedExisting.status,
          expectedVersion,
          grantFenceId,
          grantFenceId,
          grantFenceInitiatedAtIso,
        )
        .first<IdentityLinkRow>()
    } else {
      row = await db
        .prepare(
          `INSERT INTO identra_identity_links (
            id,issuer,subject,user_id,external_email,external_email_verified,
            external_name,external_avatar_url,status,last_security_version,
            linked_at,updated_at
          )
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?
          WHERE (
            ? IS NULL OR NOT EXISTS (
              SELECT 1 FROM identra_processed_events
              WHERE event_id=? AND processed_at>=?
            )
          )
          ON CONFLICT(issuer,subject) DO UPDATE SET
            external_email=excluded.external_email,
            external_email_verified=excluded.external_email_verified,
            external_name=excluded.external_name,
            external_avatar_url=excluded.external_avatar_url,
            status=excluded.status,
            last_security_version=MAX(identra_identity_links.last_security_version,excluded.last_security_version),
            updated_at=excluded.updated_at
          WHERE identra_identity_links.user_id=excluded.user_id
            AND identra_identity_links.status='active'
            AND identra_identity_links.last_security_version<=excluded.last_security_version
          RETURNING id,issuer,subject,user_id,external_email,external_email_verified,external_name,external_avatar_url,status,last_security_version,linked_at,updated_at`,
        )
        .bind(
          id,
          input.issuer,
          input.subject,
          input.userId,
          input.externalEmail ?? null,
          input.externalEmailVerified ? 1 : 0,
          input.externalName ?? null,
          input.externalAvatarUrl ?? null,
          status,
          securityVersion,
          now,
          now,
          grantFenceId,
          grantFenceId,
          grantFenceInitiatedAtIso,
        )
        .first<IdentityLinkRow>()
    }
  } catch (error) {
    const existingForUser = await getIdentraIdentityLinkByUserId(
      db,
      input.issuer,
      input.userId,
    )
    if (existingForUser && existingForUser.subject !== input.subject) {
      throw new IdentraSsoConfigError(
        409,
        'Account is already linked to another Uniiem ID',
        'already_linked',
      )
    }
    throw error
  }
  if (!row) {
    if (grantFenceId && grantFenceInitiatedAtIso) {
      const fenced = await db
        .prepare(
          'SELECT 1 AS ok FROM identra_processed_events WHERE event_id=? AND processed_at>=?',
        )
        .bind(grantFenceId, grantFenceInitiatedAtIso)
        .first<{ ok: number }>()
      if (fenced) {
        throw new IdentraSsoConfigError(
          403,
          'Uniiem ID grant has been revoked',
          'account_revoked',
        )
      }
    }
    const current = await getIdentraIdentityLinkBySubject(
      db,
      input.issuer,
      input.subject,
    )
    if (current && current.userId !== input.userId) {
      throw new IdentraSsoConfigError(
        409,
        'Uniiem ID is already linked to another account',
        'already_bound_other',
      )
    }
    if (current?.status === 'frozen') {
      throw new IdentraSsoConfigError(
        403,
        'Uniiem ID link is frozen',
        'account_frozen',
      )
    }
    if (current?.status === 'revoked') {
      throw new IdentraSsoConfigError(
        403,
        'Uniiem ID link is revoked',
        'account_revoked',
      )
    }
    throw new IdentraSsoConfigError(
      409,
      'Uniiem ID link state changed concurrently',
      'link_state_changed',
    )
  }
  return mapIdentityLinkRow(row)
}

export async function updateIdentraIdentityLinkProfile(
  db: PlatformD1,
  input: {
    issuer: string
    subject: string
    externalEmail?: string | null
    externalEmailVerified?: boolean
    externalName?: string | null
    externalAvatarUrl?: string | null
    lastSecurityVersion?: number
    nowIso?: string | number | Date
  },
): Promise<boolean> {
  const now = toIsoString(input.nowIso)
  const securityVersion =
    input.lastSecurityVersion !== undefined
      ? Math.max(0, Math.trunc(input.lastSecurityVersion))
      : null
  const result = await db
    .prepare(
      `UPDATE identra_identity_links
       SET external_email=CASE WHEN ?=1 THEN ? ELSE external_email END,
           external_email_verified=CASE WHEN ?=1 THEN ? ELSE external_email_verified END,
           external_name=CASE WHEN ?=1 THEN ? ELSE external_name END,
           external_avatar_url=CASE WHEN ?=1 THEN ? ELSE external_avatar_url END,
           last_security_version=CASE WHEN ? IS NULL THEN last_security_version ELSE MAX(last_security_version,?) END,
           updated_at=?
       WHERE issuer=? AND subject=?`,
    )
    .bind(
      input.externalEmail !== undefined ? 1 : 0,
      input.externalEmail ?? null,
      input.externalEmailVerified !== undefined ? 1 : 0,
      input.externalEmailVerified ? 1 : 0,
      input.externalName !== undefined ? 1 : 0,
      input.externalName ?? null,
      input.externalAvatarUrl !== undefined ? 1 : 0,
      input.externalAvatarUrl ?? null,
      securityVersion,
      securityVersion,
      now,
      input.issuer,
      input.subject,
    )
    .run()
  return result.meta.changes > 0
}

export async function updateIdentraIdentityLinkStatus(
  db: PlatformD1,
  input: {
    issuer: string
    subject: string
    status: IdentraLinkStatus
    securityVersion?: number
    expectedStatus?: IdentraLinkStatus
    expectedSecurityVersion?: number
    maxCurrentSecurityVersion?: number
    nowIso?: string | number | Date
  },
): Promise<boolean> {
  const now = toIsoString(input.nowIso)
  const securityVersion =
    input.securityVersion !== undefined
      ? Math.max(0, Math.trunc(input.securityVersion))
      : null
  const expectedStatus = input.expectedStatus ?? null
  const expectedSecurityVersion =
    input.expectedSecurityVersion !== undefined
      ? Math.max(0, Math.trunc(input.expectedSecurityVersion))
      : null
  const maxCurrentSecurityVersion =
    input.maxCurrentSecurityVersion !== undefined
      ? Math.max(0, Math.trunc(input.maxCurrentSecurityVersion))
      : null
  const result = await db
    .prepare(
      `UPDATE identra_identity_links
       SET status=?,
           last_security_version=CASE WHEN ? IS NULL THEN last_security_version ELSE MAX(last_security_version,?) END,
           updated_at=?
       WHERE issuer=? AND subject=?
         AND (? IS NULL OR status=?)
         AND (? IS NULL OR last_security_version=?)
         AND (? IS NULL OR last_security_version<=?)`,
    )
    .bind(
      input.status,
      securityVersion,
      securityVersion,
      now,
      input.issuer,
      input.subject,
      expectedStatus,
      expectedStatus,
      expectedSecurityVersion,
      expectedSecurityVersion,
      maxCurrentSecurityVersion,
      maxCurrentSecurityVersion,
    )
    .run()
  return result.meta.changes > 0
}

/**
 * Reconciles an active provider state against stored row state inside one atomic
 * transaction: recovers a stored `frozen` link when `last_security_version < securityVersion`,
 * advances version for stored `active`/`revoked` links without unrevoking `revoked`,
 * and leaves equal or newer freezes unchanged.
 */
export async function reconcileActiveIdentraIdentityLink(
  db: PlatformD1,
  input: {
    issuer: string
    subject: string
    securityVersion: number
    nowIso?: string | number | Date
  },
): Promise<{ updated: boolean; unfrozen: boolean }> {
  const now = toIsoString(input.nowIso)
  const securityVersion = Math.max(0, Math.trunc(input.securityVersion))
  const results = await db.batch([
    db
      .prepare(
        `UPDATE identra_identity_links
         SET status='active',
             last_security_version=MAX(last_security_version,?),
             updated_at=?
         WHERE issuer=? AND subject=?
           AND status='frozen' AND last_security_version<?`,
      )
      .bind(securityVersion, now, input.issuer, input.subject, securityVersion),
    db
      .prepare(
        `UPDATE identra_identity_links
         SET last_security_version=MAX(last_security_version,?),
             updated_at=?
         WHERE issuer=? AND subject=?
           AND status<>'frozen' AND last_security_version<?`,
      )
      .bind(securityVersion, now, input.issuer, input.subject, securityVersion),
  ])
  const unfrozen = (results[0]?.meta.changes ?? 0) > 0
  const advanced = (results[1]?.meta.changes ?? 0) > 0
  return { updated: unfrozen || advanced, unfrozen }
}

/**
 * Atomically transitions a `revoked` link whose subject was confirmed non-deleted
 * by Identra's live revocation state (`POST /api/v1/revocation/check`).
 * Enforces exact CAS on `(status='revoked', last_security_version=expectedSecurityVersion)`,
 * requires a persisted `fence:grant` marker in SQL, and optionally enforces that no
 * newer `grant.revoked` fence landed at or after `grantFenceInitiatedAt`.
 */
export async function healGrantRevokedIdentraIdentityLink(
  db: PlatformD1,
  input: {
    issuer: string
    subject: string
    status: 'active' | 'frozen'
    securityVersion: number
    expectedSecurityVersion: number
    grantFenceInitiatedAt?: string | number | Date | null
    nowIso?: string | number | Date
  },
): Promise<boolean> {
  const now = toIsoString(input.nowIso)
  const securityVersion = Math.max(0, Math.trunc(input.securityVersion))
  const expectedSecurityVersion = Math.max(
    0,
    Math.trunc(input.expectedSecurityVersion),
  )
  if (securityVersion < expectedSecurityVersion) {
    return false
  }
  const encodedGrantFenceId = identraGrantRevocationFenceId(
    input.issuer,
    input.subject,
  )
  const rawGrantFenceId = `fence:grant:${input.issuer}:${input.subject}`
  const grantFenceInitiatedAtIso =
    input.grantFenceInitiatedAt !== undefined &&
    input.grantFenceInitiatedAt !== null
      ? toIsoString(input.grantFenceInitiatedAt)
      : null
  const result = await db
    .prepare(
      `UPDATE identra_identity_links
       SET status=?,
           last_security_version=MAX(last_security_version,?),
           updated_at=?
       WHERE issuer=? AND subject=?
         AND status='revoked'
         AND last_security_version=?
         AND EXISTS (
           SELECT 1 FROM identra_processed_events
           WHERE issuer=? AND event_type='fence:grant'
             AND event_id IN (?,?)
         )
         AND (
           ? IS NULL OR NOT EXISTS (
             SELECT 1 FROM identra_processed_events
             WHERE issuer=? AND event_type='fence:grant'
               AND event_id IN (?,?)
               AND processed_at>=?
           )
         )`,
    )
    .bind(
      input.status,
      securityVersion,
      now,
      input.issuer,
      input.subject,
      expectedSecurityVersion,
      input.issuer,
      encodedGrantFenceId,
      rawGrantFenceId,
      grantFenceInitiatedAtIso,
      input.issuer,
      encodedGrantFenceId,
      rawGrantFenceId,
      grantFenceInitiatedAtIso,
    )
    .run()
  return result.meta.changes > 0
}

/**
 * Atomically deletes a user's Identra identity link only while another usable
 * login method (password, configured linked social provider, or passkey) exists.
 */
export async function deleteIdentraIdentityLink(
  db: PlatformD1,
  storageSecret: string,
  issuer: string,
  userId: number,
): Promise<{ deleted: boolean; reason?: 'not_found' | 'last_login_method' }> {
  const enabled = Object.keys(await socialLoginProviders(db, storageSecret))
  const placeholders = enabled.map(() => '?').join(',') || 'NULL'
  const deleted = await db
    .prepare(
      `DELETE FROM identra_identity_links
       WHERE issuer=? AND user_id=?
       AND (
         EXISTS (
           SELECT 1 FROM platform_accounts a
           WHERE a.user_id=? AND (
             (a.provider_id='credential' AND a.password IS NOT NULL AND a.password<>'')
             OR (a.provider_id IN (${placeholders}) AND EXISTS (
               SELECT 1 FROM platform_social_login_providers p
               WHERE p.provider=a.provider_id AND p.client_id<>'' AND p.credentials_ciphertext<>''
             ))
           )
         )
         OR EXISTS (SELECT 1 FROM platform_passkeys pk WHERE pk.user_id=?)
       )
       RETURNING id`,
    )
    .bind(issuer, userId, userId, ...enabled, userId)
    .first<{ id: string }>()
  if (deleted) return { deleted: true }
  const existing = await getIdentraIdentityLinkByUserId(db, issuer, userId)
  return {
    deleted: false,
    reason: existing ? 'last_login_method' : 'not_found',
  }
}

/* -------------------------------------------------------------------------- */
/* identra_session_meta CRUD & session revocation                             */
/* -------------------------------------------------------------------------- */

export async function insertIdentraSessionMeta(
  db: PlatformD1,
  input: {
    sessionId: number | string
    issuer: string
    subject: string
    identraSid?: string | null
    authTime?: number | null
    acr?: string | null
    amr?: readonly string[] | null
    securityVersion?: number
    idTokenHintEnc?: string
    createdAt?: string | number | Date
  },
): Promise<void> {
  const sessionId = toPositiveInt(input.sessionId)
  if (!sessionId) {
    throw new IdentraSsoConfigError(400, 'Invalid platform session ID')
  }
  const createdAt = toIsoString(input.createdAt)
  const securityVersion = Math.max(0, Math.trunc(input.securityVersion ?? 0))
  await db
    .prepare(
      `INSERT INTO identra_session_meta (
        session_id,issuer,subject,identra_sid,auth_time,acr,amr_json,
        security_version,id_token_hint_enc,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET
        issuer=excluded.issuer,
        subject=excluded.subject,
        identra_sid=excluded.identra_sid,
        auth_time=excluded.auth_time,
        acr=excluded.acr,
        amr_json=excluded.amr_json,
        security_version=excluded.security_version,
        id_token_hint_enc=excluded.id_token_hint_enc,
        created_at=excluded.created_at`,
    )
    .bind(
      sessionId,
      input.issuer,
      input.subject,
      input.identraSid ?? null,
      input.authTime ?? null,
      input.acr ?? null,
      serializeAmr(input.amr),
      securityVersion,
      input.idTokenHintEnc ?? '',
      createdAt,
    )
    .run()
}

export async function getIdentraSessionMeta(
  db: PlatformD1,
  sessionId: number | string,
): Promise<IdentraSessionMetaRecord | null> {
  const id = toPositiveInt(sessionId)
  if (!id) return null
  const row = await db
    .prepare(
      'SELECT session_id,issuer,subject,identra_sid,auth_time,acr,amr_json,security_version,id_token_hint_enc,created_at FROM identra_session_meta WHERE session_id=?',
    )
    .bind(id)
    .first<SessionMetaRow>()
  return row ? mapSessionMetaRow(row) : null
}

export async function listActiveIdentraSessionsForReconciliation(
  db: PlatformD1,
  issuer: string,
  nowMs = Date.now(),
): Promise<ActiveIdentraSessionTarget[]> {
  const rows = await allRows<{
    session_id: number
    user_id: number
    subject: string
    identra_sid: string | null
    security_version: number
  }>(
    db
      .prepare(
        `SELECT m.session_id,s.user_id,m.subject,m.identra_sid,m.security_version
         FROM identra_session_meta m
         JOIN platform_auth_sessions s ON s.id=m.session_id
         WHERE m.issuer=? AND s.expires_at>?`,
      )
      .bind(issuer, nowMs),
  )
  return rows.map((row) => ({
    sessionId: row.session_id,
    userId: row.user_id,
    subject: row.subject,
    identraSid: row.identra_sid,
    securityVersion: row.security_version,
  }))
}

/**
 * Revokes platform auth sessions matching `(issuer, identraSid)` (and optional `subject`).
 * Deletes from `platform_auth_sessions` so `ON DELETE CASCADE` clears `identra_session_meta`,
 * with an explicit fallback cleanup in the same batch.
 */
export async function revokeIdentraSessionsBySid(
  db: PlatformD1,
  issuer: string,
  identraSid: string,
  subject?: string | null,
): Promise<number> {
  if (!identraSid) return 0
  if (subject) {
    const deleted = await allRows<{ id: number }>(
      db
        .prepare(
          'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND subject=?) RETURNING id',
        )
        .bind(issuer, identraSid, subject),
    )
    if (deleted.length > 0) {
      await db
        .prepare(
          'DELETE FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
        )
        .bind(issuer, identraSid, subject)
        .run()
    }
    return deleted.length
  }
  const deleted = await allRows<{ id: number }>(
    db
      .prepare(
        'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND identra_sid=?) RETURNING id',
      )
      .bind(issuer, identraSid),
  )
  if (deleted.length > 0) {
    await db
      .prepare(
        'DELETE FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .bind(issuer, identraSid)
      .run()
  }
  return deleted.length
}

/** Revokes all platform auth sessions associated with `(issuer, subject)`. */
export async function revokeIdentraSessionsBySubject(
  db: PlatformD1,
  issuer: string,
  subject: string,
): Promise<number> {
  if (!subject) return 0
  const deleted = await allRows<{ id: number }>(
    db
      .prepare(
        'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND subject=?) RETURNING id',
      )
      .bind(issuer, subject),
  )
  if (deleted.length > 0) {
    await db
      .prepare(
        'DELETE FROM identra_session_meta WHERE issuer=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .bind(issuer, subject)
      .run()
  }
  return deleted.length
}

/** Revokes all platform auth sessions for `userId` (including cascading `identra_session_meta`). */
export async function revokeIdentraSessionsByUserId(
  db: PlatformD1,
  userId: number,
): Promise<number> {
  const deleted = await allRows<{ id: number }>(
    db
      .prepare(
        'DELETE FROM platform_auth_sessions WHERE user_id=? RETURNING id',
      )
      .bind(userId),
  )
  if (deleted.length > 0) {
    await db
      .prepare(
        'DELETE FROM identra_session_meta WHERE NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .run()
  }
  return deleted.length
}

/* -------------------------------------------------------------------------- */
/* identra_pending_onboarding CRUD                                            */
/* -------------------------------------------------------------------------- */

export async function createIdentraPendingOnboarding(
  db: PlatformD1,
  input: {
    token?: string
    issuer: string
    subject: string
    identraSid?: string | null
    externalEmail?: string | null
    externalEmailVerified?: boolean
    externalName?: string | null
    externalAvatarUrl?: string | null
    authTime?: number | null
    acr?: string | null
    amr?: readonly string[] | null
    securityVersion?: number
    idTokenHintEnc?: string
    mode?: IdentraOnboardingMode
    conflictUserId?: number | null
    returnTo?: string
    initiatedAt?: string | number | Date | null
    expiresAt: string | number | Date
    createdAt?: string | number | Date
  },
): Promise<string> {
  const token = input.token ?? generateOnboardingToken()
  const createdAt = toIsoString(input.createdAt)
  const initiatedAt =
    input.initiatedAt !== undefined && input.initiatedAt !== null
      ? toIsoString(input.initiatedAt)
      : null
  const expiresAt = toIsoString(input.expiresAt)
  const securityVersion = Math.max(0, Math.trunc(input.securityVersion ?? 0))
  await db
    .prepare(
      `INSERT INTO identra_pending_onboarding (
        token,issuer,subject,identra_sid,external_email,external_email_verified,
        external_name,external_avatar_url,auth_time,acr,amr_json,security_version,
        id_token_hint_enc,mode,conflict_user_id,return_to,initiated_at,expires_at,consumed_at,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,
    )
    .bind(
      token,
      input.issuer,
      input.subject,
      input.identraSid ?? null,
      input.externalEmail ?? null,
      input.externalEmailVerified ? 1 : 0,
      input.externalName ?? null,
      input.externalAvatarUrl ?? null,
      input.authTime ?? null,
      input.acr ?? null,
      serializeAmr(input.amr),
      securityVersion,
      input.idTokenHintEnc ?? '',
      input.mode ?? 'claim',
      input.conflictUserId ?? null,
      input.returnTo ?? '/workspace',
      initiatedAt,
      expiresAt,
      createdAt,
    )
    .run()
  return token
}

export async function getValidIdentraPendingOnboarding(
  db: PlatformD1,
  token: string,
  nowIso?: string | number | Date,
): Promise<IdentraPendingOnboardingRecord | null> {
  if (!token) return null
  const now = toIsoString(nowIso)
  const row = await db
    .prepare(
      'SELECT token,issuer,subject,identra_sid,external_email,external_email_verified,external_name,external_avatar_url,auth_time,acr,amr_json,security_version,id_token_hint_enc,mode,conflict_user_id,return_to,initiated_at,expires_at,consumed_at,created_at FROM identra_pending_onboarding WHERE token=? AND consumed_at IS NULL AND expires_at>?',
    )
    .bind(token, now)
    .first<PendingOnboardingRow>()
  return row ? mapPendingOnboardingRow(row) : null
}

/** Atomically consumes a single-use unexpired pending onboarding record. */
export async function consumeIdentraPendingOnboarding(
  db: PlatformD1,
  token: string,
  nowIso?: string | number | Date,
): Promise<IdentraPendingOnboardingRecord | null> {
  if (!token) return null
  const now = toIsoString(nowIso)
  const row = await db
    .prepare(
      'UPDATE identra_pending_onboarding SET consumed_at=? WHERE token=? AND consumed_at IS NULL AND expires_at>? RETURNING token,issuer,subject,identra_sid,external_email,external_email_verified,external_name,external_avatar_url,auth_time,acr,amr_json,security_version,id_token_hint_enc,mode,conflict_user_id,return_to,initiated_at,expires_at,consumed_at,created_at',
    )
    .bind(now, token, now)
    .first<PendingOnboardingRow>()
  return row ? mapPendingOnboardingRow(row) : null
}

/** Invalidates active pending onboarding rows for `(issuer, subject)` (optionally scoped by sid, creation cutoff, or excluding a token). */
export async function invalidateIdentraPendingOnboardingBySubject(
  db: PlatformD1,
  issuer: string,
  subject: string,
  options?: {
    identraSid?: string | null
    createdBeforeIso?: string | null
    excludeToken?: string | null
    nowIso?: string | number | Date
  },
): Promise<number> {
  if (!issuer || !subject) return 0
  const now = toIsoString(options?.nowIso)
  const identraSid = options?.identraSid ?? null
  const createdBeforeIso = options?.createdBeforeIso ?? null
  const excludeToken = options?.excludeToken ?? null
  const result = await db
    .prepare(
      `UPDATE identra_pending_onboarding
       SET consumed_at=?
       WHERE issuer=? AND subject=? AND consumed_at IS NULL
         AND (? IS NULL OR identra_sid=?)
         AND (? IS NULL OR COALESCE(initiated_at,created_at)<?)
         AND (? IS NULL OR token<>?)`,
    )
    .bind(
      now,
      issuer,
      subject,
      identraSid,
      identraSid,
      createdBeforeIso,
      createdBeforeIso,
      excludeToken,
      excludeToken,
    )
    .run()
  return result.meta.changes
}

/* -------------------------------------------------------------------------- */
/* identra_processed_events & retention pruning                               */
/* -------------------------------------------------------------------------- */

/** Atomically records a processed logout/webhook event ID for replay deduplication. */
export async function recordIdentraProcessedEvent(
  db: PlatformD1,
  input: {
    eventId: string
    eventType: string
    issuer: string
    processedAt?: string | number | Date
  },
): Promise<{ inserted: boolean }> {
  const processedAt = toIsoString(input.processedAt)
  const result = await db
    .prepare(
      'INSERT OR IGNORE INTO identra_processed_events(event_id,event_type,issuer,processed_at) VALUES(?,?,?,?)',
    )
    .bind(input.eventId, input.eventType, input.issuer, processedAt)
    .run()
  return { inserted: result.meta.changes === 1 }
}

export async function hasIdentraProcessedEvent(
  db: PlatformD1,
  eventId: string,
): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM identra_processed_events WHERE event_id=?')
    .bind(eventId)
    .first<{ ok: number }>()
  return Boolean(row)
}

export interface IdentraRevocationFence {
  sidRevoked: boolean
  minSecurityVersion: number | null
  versionRevokedAtMs: number | null
  subjectProviderCutoffMs: number | null
  subjectServerRevokedAtMs: number | null
  grantRevokedAtMs: number | null
}

export function identraSidRevocationFenceId(
  issuer: string,
  sid: string,
): string {
  return `fence:sid:${encodeURIComponent(issuer)}:${encodeURIComponent(sid)}`
}

export function identraSubjectVersionFenceId(
  issuer: string,
  subject: string,
): string {
  return `fence:sub_ver:${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`
}

export function identraSubjectCutoffFenceId(
  issuer: string,
  subject: string,
): string {
  return `fence:sub_at:${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`
}

export function identraGrantRevocationFenceId(
  issuer: string,
  subject: string,
): string {
  return `fence:grant:${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`
}

/** Prepares an idempotent SID revocation fence statement for inclusion in an atomic D1 batch. */
export function prepareIdentraSidRevocationFence(
  db: PlatformD1,
  issuer: string,
  sid: string,
  nowIso?: string | number | Date,
): D1Statement {
  const now = toIsoString(nowIso)
  return db
    .prepare(
      `INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at)
       VALUES(?,?,?,?)
       ON CONFLICT(event_id) DO UPDATE SET
         processed_at=MAX(identra_processed_events.processed_at,excluded.processed_at)`,
    )
    .bind(identraSidRevocationFenceId(issuer, sid), 'fence:sid', issuer, now)
}

/**
 * Prepares a monotonic subject security-version revocation fence statement for
 * atomic D1 batching. Always persists via monotonic MAX even if the identity link
 * has already advanced (e.g. from `user.email_changed`), so older identities remain fenced.
 */
export function prepareIdentraSubjectVersionFence(
  db: PlatformD1,
  issuer: string,
  subject: string,
  securityVersion: number,
  nowIso?: string | number | Date,
): D1Statement {
  const now = toIsoString(nowIso)
  const version = Math.max(0, Math.trunc(securityVersion))
  return db
    .prepare(
      `INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at)
       VALUES(?,?,?,?)
       ON CONFLICT(event_id) DO UPDATE SET
         event_type=CAST(MAX(CAST(identra_processed_events.event_type AS INTEGER),CAST(excluded.event_type AS INTEGER)) AS TEXT),
         processed_at=MAX(identra_processed_events.processed_at,excluded.processed_at)`,
    )
    .bind(
      identraSubjectVersionFenceId(issuer, subject),
      String(version),
      issuer,
      now,
    )
}

/** Prepares a monotonic subject timestamp revocation fence statement (non-versioned subject revocations). */
export function prepareIdentraSubjectCutoffFence(
  db: PlatformD1,
  issuer: string,
  subject: string,
  providerCutoffMs: number,
  serverFenceIso?: string | number | Date,
): D1Statement {
  const serverIso = toIsoString(serverFenceIso)
  const cutoff = Math.max(0, Math.trunc(providerCutoffMs))
  return db
    .prepare(
      `INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at)
       VALUES(?,?,?,?)
       ON CONFLICT(event_id) DO UPDATE SET
         event_type=CAST(MAX(CAST(identra_processed_events.event_type AS INTEGER),CAST(excluded.event_type AS INTEGER)) AS TEXT),
         processed_at=MAX(identra_processed_events.processed_at,excluded.processed_at)`,
    )
    .bind(
      identraSubjectCutoffFenceId(issuer, subject),
      String(cutoff),
      issuer,
      serverIso,
    )
}

/**
 * Prepares a monotonic grant-revocation fence statement for `(issuer, subject)`
 * so `grant.revoked` is enforced even when no `identra_identity_links` row exists yet.
 */
export function prepareIdentraGrantRevocationFence(
  db: PlatformD1,
  issuer: string,
  subject: string,
  nowIso?: string | number | Date,
): D1Statement {
  const now = toIsoString(nowIso)
  return db
    .prepare(
      `INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at)
       VALUES(?,?,?,?)
       ON CONFLICT(event_id) DO UPDATE SET
         processed_at=MAX(identra_processed_events.processed_at,excluded.processed_at)`,
    )
    .bind(
      identraGrantRevocationFenceId(issuer, subject),
      'fence:grant',
      issuer,
      now,
    )
}

/** Reads persisted SID, subject, and grant revocation fences for `(issuer, subject, identraSid)` in one query. */
export async function getIdentraRevocationFence(
  db: PlatformD1,
  issuer: string,
  subject: string,
  identraSid?: string | null,
): Promise<IdentraRevocationFence> {
  const subVerId = identraSubjectVersionFenceId(issuer, subject)
  const subAtId = identraSubjectCutoffFenceId(issuer, subject)
  const grantId = identraGrantRevocationFenceId(issuer, subject)
  const sidId = identraSid
    ? identraSidRevocationFenceId(issuer, identraSid)
    : null

  const rows = sidId
    ? await allRows<{
        event_id: string
        event_type: string
        processed_at: string
      }>(
        db
          .prepare(
            'SELECT event_id,event_type,processed_at FROM identra_processed_events WHERE event_id IN (?,?,?,?)',
          )
          .bind(subVerId, subAtId, grantId, sidId),
      )
    : await allRows<{
        event_id: string
        event_type: string
        processed_at: string
      }>(
        db
          .prepare(
            'SELECT event_id,event_type,processed_at FROM identra_processed_events WHERE event_id IN (?,?,?)',
          )
          .bind(subVerId, subAtId, grantId),
      )

  let sidRevoked = false
  let minSecurityVersion: number | null = null
  let versionRevokedAtMs: number | null = null
  let subjectProviderCutoffMs: number | null = null
  let subjectServerRevokedAtMs: number | null = null
  let grantRevokedAtMs: number | null = null

  for (const row of rows) {
    if (sidId && row.event_id === sidId) {
      sidRevoked = true
    } else if (row.event_id === subVerId) {
      const parsedVer = Number(row.event_type)
      if (Number.isInteger(parsedVer) && parsedVer > 0) {
        minSecurityVersion = parsedVer
      }
      const parsedTs = Date.parse(row.processed_at)
      if (Number.isFinite(parsedTs)) {
        versionRevokedAtMs = parsedTs
      }
    } else if (row.event_id === subAtId) {
      const parsedCutoff = Number(row.event_type)
      if (Number.isFinite(parsedCutoff) && parsedCutoff > 0) {
        subjectProviderCutoffMs = parsedCutoff
      }
      const parsedTs = Date.parse(row.processed_at)
      if (Number.isFinite(parsedTs)) {
        subjectServerRevokedAtMs = parsedTs
      }
    } else if (row.event_id === grantId) {
      const parsedTs = Date.parse(row.processed_at)
      if (Number.isFinite(parsedTs)) {
        grantRevokedAtMs = parsedTs
      }
    }
  }

  return {
    sidRevoked,
    minSecurityVersion,
    versionRevokedAtMs,
    subjectProviderCutoffMs,
    subjectServerRevokedAtMs,
    grantRevokedAtMs,
  }
}

/** Deletes expired transactions, expired pending onboarding rows, and processed events older than 30 days. */
export async function pruneIdentraTransientRows(
  db: PlatformD1,
  nowIso?: string | number | Date,
): Promise<{
  authTxDeleted: number
  pendingOnboardingDeleted: number
  processedEventsDeleted: number
}> {
  const now = toIsoString(nowIso)
  const cutoff = new Date(
    Date.parse(now) - PROCESSED_EVENTS_RETENTION_DAYS * DAY_MS,
  ).toISOString()
  const results = await db.batch([
    db.prepare('DELETE FROM identra_auth_tx WHERE expires_at<=?').bind(now),
    db
      .prepare('DELETE FROM identra_pending_onboarding WHERE expires_at<=?')
      .bind(now),
    db
      .prepare('DELETE FROM identra_processed_events WHERE processed_at<?')
      .bind(cutoff),
  ])
  return {
    authTxDeleted: results[0]?.meta.changes ?? 0,
    pendingOnboardingDeleted: results[1]?.meta.changes ?? 0,
    processedEventsDeleted: results[2]?.meta.changes ?? 0,
  }
}
