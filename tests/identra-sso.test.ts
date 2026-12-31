import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import * as h3 from 'h3'
import ts from 'typescript'
import { computed, nextTick, ref, watch } from 'vue'
import * as identraContracts from '../packages/contracts/src/identra-sso.ts'
import {
  IDENTRA_ERROR_CODES,
  identraSecretCipher,
  identraSsoEndpoints,
  maskIdentraSecret,
  normalizeIdentraIssuerUrl,
  parseIdentraWebhookSecrets,
  resolveIdentraExternalAvatarUrl,
  shouldAllowInsecureIdentraRequests,
  trimTrailingSlashes,
} from '../packages/contracts/src/identra-sso.ts'
import * as processorContracts from '../packages/contracts/src/processor.ts'
import type { D1Statement, PlatformD1 } from '../packages/platform/src/index.ts'
import * as accountActivityPlatform from '../packages/platform/src/account-activity.ts'
import * as accountConnectionsPlatform from '../packages/platform/src/account-connections.ts'
import {
  accountConnections,
  unlinkLoginAccount,
} from '../packages/platform/src/account-connections.ts'
import { purgeAccounts } from '../packages/platform/src/account-purge.ts'
import * as identraPlatform from '../packages/platform/src/identra-sso.ts'
import {
  identraSsoAdminConfig,
  identraSsoPublicConfig,
  identraSsoRuntimeConfig,
  saveIdentraSsoConfig,
  testIdentraSsoConnection,
} from '../packages/platform/src/identra-sso.ts'
import * as mailPlatform from '../packages/platform/src/mail.ts'
import * as socialLoginPlatform from '../packages/platform/src/social-login.ts'
import { saveSocialLoginProvider } from '../packages/platform/src/social-login.ts'
import * as platformEmail from '../apps/shared/platform/email.ts'
import * as platformRuntime from '../apps/shared/platform/runtime.ts'
import { createAccountAuth } from '../apps/cloud/server/utils/account-auth.ts'
import * as accountRoutes from '../apps/cloud/server/utils/account-routes.ts'
import * as identraUtils from '../apps/cloud/server/utils/identra.ts'
import {
  clearIdentraClientCacheForTest,
  getIdentraClient,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo as sanitizeServerIdentraReturnTo,
  setIdentraFetchForTest,
} from '../apps/cloud/server/utils/identra.ts'
import * as identraAvatarUtils from '../apps/cloud/server/utils/identra-avatar.ts'
import { reconcileIdentraRevocations } from '../apps/cloud/server/utils/identra-reconcile.ts'
import * as identraTotpUtils from '../apps/cloud/server/utils/identra-totp.ts'
import * as identraWebhookUtils from '../apps/cloud/server/utils/identra-webhook.ts'
import { readSiteBody } from '../apps/cloud/server/utils/site-body.ts'
import {
  accountError,
  identraError,
} from '../apps/cloud/app/utils/account-error.ts'
import { purchaseReturnPath } from '../apps/cloud/app/utils/plan-purchase.ts'
import { splitSqlQuery } from './helpers/sql.ts'

function loadClientAuthDestinationModule() {
  const source = readFileSync(
    new URL(
      '../apps/cloud/app/composables/useCloudAuthDestination.ts',
      import.meta.url,
    ),
    'utf8',
  )
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  new Function('exports', 'module', 'require', code)(
    mod.exports,
    mod,
    (specifier: string) => {
      if (specifier === '../utils/plan-purchase') return { purchaseReturnPath }
      throw new Error(`Unexpected import "${specifier}"`)
    },
  )
  return mod.exports as {
    sanitizeIdentraReturnTo: (raw: unknown, fallback?: string) => string
    identraLoginHref: (returnTo?: string) => string
    identraLinkHref: (returnTo?: string) => string
  }
}

const { sanitizeIdentraReturnTo: sanitizeClientIdentraReturnTo } =
  loadClientAuthDestinationModule()

const require = createRequire(import.meta.url)
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve('wrangler/package.json'),
)('miniflare')
const cloudRequire = createRequire(
  new URL('../apps/cloud/package.json', import.meta.url),
)

const PORTAL_ORIGIN = 'https://app.chronoframe.art'
const ISSUER_URL = 'https://id.uniiem.example'
const CLIENT_ID = 'cli_chronoframe_test'
const CLIENT_SECRET = 'sec_chronoframe_test_client_secret_value'
const WEBHOOK_SECRET_CURRENT = 'whk_current_secret_abcdefghijklmnopqrstuvwxyz'
const WEBHOOK_SECRET_PREVIOUS = 'whk_previous_secret_0123456789abcdefghijkl'

// Minimal valid 1x1 PNG and JPEG fixtures.
const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const VALID_JPEG_BYTES = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9',
  'hex',
)

interface IdentraSdkModules {
  constants: Record<string, unknown>
  errors: Record<string, unknown> & {
    IdentraConfigError: abstract new (
      ...args: never[]
    ) => Error & { code: string }
  }
  oidc: Record<string, unknown>
  webhooks: Record<string, unknown>
}

let cachedSdkModules: IdentraSdkModules | null = null

async function loadSdkModules(): Promise<IdentraSdkModules> {
  if (!cachedSdkModules) {
    const [constants, errors, oidc, webhooks] = (await Promise.all([
      import(
        pathToFileURL(cloudRequire.resolve('@uniiem/identra/constants')).href
      ),
      import(
        pathToFileURL(cloudRequire.resolve('@uniiem/identra/errors')).href
      ),
      import(pathToFileURL(cloudRequire.resolve('@uniiem/identra/oidc')).href),
      import(
        pathToFileURL(cloudRequire.resolve('@uniiem/identra/webhooks')).href
      ),
    ])) as [
      IdentraSdkModules['constants'],
      IdentraSdkModules['errors'],
      IdentraSdkModules['oidc'],
      IdentraSdkModules['webhooks'],
    ]
    cachedSdkModules = { constants, errors, oidc, webhooks }
  }
  return cachedSdkModules
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `Expected ${label} to be an object`,
  )
  return value as Record<string, unknown>
}

function asStringArray(value: unknown, label: string): string[] {
  assert.ok(Array.isArray(value), `Expected ${label} to be an array`)
  for (const entry of value) {
    assert.equal(
      typeof entry,
      'string',
      `Expected ${label} items to be strings`,
    )
  }
  return value as string[]
}

function generateTotpFromUri(uri: string, nowMs = Date.now()): string {
  const secret = new URL(uri).searchParams.get('secret')!
  let end = secret.length
  while (end > 0 && secret.charCodeAt(end - 1) === 61) {
    end -= 1
  }
  let bits = ''
  for (const c of secret.slice(0, end)) {
    bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
      .indexOf(c.toUpperCase())
      .toString(2)
      .padStart(5, '0')
  }
  const key = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)),
  )
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 30_000)))
  const h = createHmac('sha1', key).update(counter).digest()
  const offset = h[19]! & 15
  return ((h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000)
    .toString()
    .padStart(6, '0')
}

interface MockIdentityClaims {
  sub: string
  email?: string | null
  emailVerified?: boolean
  name?: string | null
  picture?: string | null
  sid?: string
  authTime?: number
  acr?: string
  amr?: string[]
  mfaVerified?: boolean
  securityVersion?: number
  omitEmailFromIdToken?: boolean
  omitNameFromIdToken?: boolean
  omitPictureFromIdToken?: boolean
}

function createMockIdentraProvider(options?: {
  issuer?: string
  clientId?: string
  clientSecret?: string
}) {
  const issuer = options?.issuer ?? ISSUER_URL
  const clientId = options?.clientId ?? CLIENT_ID
  const clientSecret = options?.clientSecret ?? CLIENT_SECRET

  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  })
  const defaultPublicJwk = {
    ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    use: 'sig',
    alg: 'ES256',
    kid: 'identra-test-es256-1',
  }

  let jwksKeys: Record<string, unknown>[] = [defaultPublicJwk]
  let discoveryOverride: Record<string, unknown> | null = null
  let failDiscoveryStatus: number | null = null
  let revocationHandler:
    | ((
        body: Record<string, unknown>,
        req: Request,
      ) => Response | Promise<Response>)
    | null = null
  let avatarHandler:
    | ((url: URL, init?: RequestInit) => Response | Promise<Response>)
    | null = null

  const authCodes = new Map<
    string,
    {
      nonce: string
      codeChallenge: string
      redirectUri: string
      clientId: string
      claims: MockIdentityClaims
    }
  >()
  const accessTokens = new Map<string, MockIdentityClaims>()
  let userInfoCalls = 0
  let tokenCalls = 0
  const revocationRequests: Record<string, unknown>[] = []

  function signEs256Jwt(
    payload: Record<string, unknown>,
    headerOverrides: Record<string, unknown> = {},
    signingKey = privateKey,
  ): string {
    const header = {
      alg: 'ES256',
      typ: 'JWT',
      kid: defaultPublicJwk.kid,
      ...headerOverrides,
    }
    const encodedHeader = Buffer.from(JSON.stringify(header)).toString(
      'base64url',
    )
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
      'base64url',
    )
    const signingInput = `${encodedHeader}.${encodedPayload}`
    const sig = sign('sha256', Buffer.from(signingInput), {
      key: signingKey,
      dsaEncoding: 'ieee-p1363',
    })
    return `${signingInput}.${sig.toString('base64url')}`
  }

  function authorize(
    authorizationUrl: string,
    claims: MockIdentityClaims,
    opts?: { issOverride?: string | null },
  ): string {
    const url = new URL(authorizationUrl)
    assert.equal(url.origin, new URL(issuer).origin)
    assert.equal(url.pathname, '/api/auth/oauth2/authorize')
    assert.equal(url.searchParams.get('response_type'), 'code')
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    const state = url.searchParams.get('state')!
    const nonce = url.searchParams.get('nonce')!
    const codeChallenge = url.searchParams.get('code_challenge')!
    const redirectUri = url.searchParams.get('redirect_uri')!
    const reqClientId = url.searchParams.get('client_id')!
    assert.ok(state && nonce && codeChallenge && redirectUri && reqClientId)

    const code = `code_${randomBytes(12).toString('base64url')}`
    authCodes.set(code, {
      nonce,
      codeChallenge,
      redirectUri,
      clientId: reqClientId,
      claims,
    })

    const callback = new URL(redirectUri)
    callback.searchParams.set('code', code)
    callback.searchParams.set('state', state)
    const issParam = opts?.issOverride === undefined ? issuer : opts.issOverride
    if (issParam !== null) {
      callback.searchParams.set('iss', issParam)
    }
    return callback.toString()
  }

  function signLogoutToken(
    claims: {
      sub?: string
      sid?: string
      jti?: string
      iss?: string
      aud?: string | string[]
      iat?: number
      exp?: number
      nonce?: string
      events?: Record<string, unknown>
    },
    opts?: {
      typ?: string
      signingKey?: typeof privateKey
      kid?: string
    },
  ): string {
    const now = Math.floor(Date.now() / 1000)
    const payload: Record<string, unknown> = {
      iss: claims.iss ?? issuer,
      aud: claims.aud ?? clientId,
      iat: claims.iat ?? now,
      exp: claims.exp ?? now + 120,
      jti: claims.jti ?? `bcl_jti_${randomBytes(8).toString('hex')}`,
      events: claims.events ?? {
        'http://schemas.openid.net/event/backchannel-logout': {},
      },
      ...(claims.sub !== undefined ? { sub: claims.sub } : {}),
      ...(claims.sid !== undefined ? { sid: claims.sid } : {}),
      ...(claims.nonce !== undefined ? { nonce: claims.nonce } : {}),
    }
    return signEs256Jwt(
      payload,
      {
        typ: opts?.typ ?? 'logout+jwt',
        kid: opts?.kid ?? defaultPublicJwk.kid,
      },
      opts?.signingKey ?? privateKey,
    )
  }

  function signWebhook(
    payload: Record<string, unknown>,
    secret: string,
    opts?: {
      timestamp?: number
      rawBodyOverride?: string
      tamperAfterSign?: (raw: string) => string
      headerOverrides?: Record<string, string | null>
    },
  ): { rawBody: string; headers: Record<string, string> } {
    const tsSeconds = opts?.timestamp ?? Math.floor(Date.now() / 1000)
    const originalRaw = opts?.rawBodyOverride ?? JSON.stringify(payload)
    const digest = createHmac('sha256', secret)
      .update(`${tsSeconds}.${originalRaw}`)
      .digest('hex')
    const rawBody = opts?.tamperAfterSign
      ? opts.tamperAfterSign(originalRaw)
      : originalRaw
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-identra-signature': `t=${tsSeconds},v1=${digest}`,
      'x-identra-timestamp': String(tsSeconds),
      ...(typeof payload.jti === 'string'
        ? { 'x-identra-event-id': payload.jti }
        : {}),
      ...(typeof payload.type === 'string'
        ? { 'x-identra-event-type': payload.type }
        : {}),
    }
    if (opts?.headerOverrides) {
      for (const [k, v] of Object.entries(opts.headerOverrides)) {
        if (v === null) delete headers[k]
        else headers[k] = v
      }
    }
    return { rawBody, headers }
  }

  function verifyBasicAuth(authHeader: string): boolean {
    if (!authHeader.startsWith('Basic ')) return false
    const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString(
      'utf8',
    )
    const colon = decoded.indexOf(':')
    if (colon === -1) return false
    const decodeForm = (part: string) =>
      decodeURIComponent(part.replace(/\+/g, ' '))
    return (
      decodeForm(decoded.slice(0, colon)) === clientId &&
      decodeForm(decoded.slice(colon + 1)) === clientSecret
    )
  }

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)

    if (
      url.origin === new URL(issuer).origin &&
      url.pathname === '/.well-known/openid-configuration'
    ) {
      if (failDiscoveryStatus !== null) {
        return new Response('discovery unavailable', {
          status: failDiscoveryStatus,
        })
      }
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/api/auth/oauth2/authorize`,
        token_endpoint: `${issuer}/api/auth/oauth2/token`,
        userinfo_endpoint: `${issuer}/api/auth/oauth2/userinfo`,
        jwks_uri: `${issuer}/api/auth/oauth2/jwks`,
        end_session_endpoint: `${issuer}/api/auth/oauth2/end-session`,
        response_types_supported: ['code'],
        subject_types_supported: ['public', 'pairwise'],
        id_token_signing_alg_values_supported: ['ES256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'client_secret_basic',
          'client_secret_post',
          'none',
        ],
        backchannel_logout_supported: true,
        backchannel_logout_session_supported: true,
        authorization_response_iss_parameter_supported: true,
        ...discoveryOverride,
      })
    }

    if (
      url.origin === new URL(issuer).origin &&
      url.pathname === '/api/auth/oauth2/jwks'
    ) {
      return Response.json({ keys: jwksKeys })
    }

    if (
      url.origin === new URL(issuer).origin &&
      url.pathname === '/api/auth/oauth2/token'
    ) {
      tokenCalls += 1
      const authHeader = request.headers.get('authorization') || ''
      if (!verifyBasicAuth(authHeader)) {
        return Response.json(
          { error: 'invalid_client', error_description: 'Bad client auth' },
          { status: 401 },
        )
      }
      const form = new URLSearchParams(await request.text())
      const code = form.get('code') || ''
      const verifier = form.get('code_verifier') || ''
      const redirectUri = form.get('redirect_uri') || ''
      const grant = authCodes.get(code)
      if (!grant) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'Unknown code' },
          { status: 400 },
        )
      }
      authCodes.delete(code)
      const computedChallenge = createHash('sha256')
        .update(verifier)
        .digest('base64url')
      if (computedChallenge !== grant.codeChallenge) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'PKCE mismatch' },
          { status: 400 },
        )
      }
      if (redirectUri !== grant.redirectUri) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'Redirect mismatch' },
          { status: 400 },
        )
      }

      const now = Math.floor(Date.now() / 1000)
      const { claims } = grant
      const idPayload: Record<string, unknown> = {
        iss: issuer,
        sub: claims.sub,
        aud: grant.clientId,
        iat: now,
        exp: now + 300,
        nonce: grant.nonce,
        sid: claims.sid ?? `ses_${randomBytes(6).toString('hex')}`,
        auth_time: claims.authTime ?? now,
        email_verified: claims.emailVerified ?? true,
        'https://id.uniiem.com/claims/acr': claims.acr ?? 'urn:uniiem:acr:aal2',
        'https://id.uniiem.com/claims/amr': claims.amr ?? ['pwd', 'otp'],
        'https://id.uniiem.com/claims/mfa_verified': claims.mfaVerified ?? true,
        'https://id.uniiem.com/claims/security_version':
          claims.securityVersion ?? 1,
        'https://id.uniiem.com/claims/app_slug': 'chronoframe',
      }
      if (!claims.omitEmailFromIdToken && claims.email) {
        idPayload.email = claims.email
      }
      if (!claims.omitNameFromIdToken && claims.name) {
        idPayload.name = claims.name
      }
      if (!claims.omitPictureFromIdToken && claims.picture) {
        idPayload.picture = claims.picture
      }

      const idToken = signEs256Jwt(idPayload)
      const accessToken = `at_${randomBytes(16).toString('base64url')}`
      accessTokens.set(accessToken, claims)
      return Response.json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: idToken,
      })
    }

    if (
      url.origin === new URL(issuer).origin &&
      url.pathname === '/api/auth/oauth2/userinfo'
    ) {
      userInfoCalls += 1
      const auth = request.headers.get('authorization') || ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const claims = accessTokens.get(token)
      if (!claims) {
        return new Response('Unauthorized', { status: 401 })
      }
      return Response.json({
        sub: claims.sub,
        ...(claims.email ? { email: claims.email } : {}),
        email_verified: claims.emailVerified ?? true,
        ...(claims.name ? { name: claims.name } : {}),
        ...(claims.picture ? { picture: claims.picture } : {}),
        'https://id.uniiem.com/claims/security_version':
          claims.securityVersion ?? 1,
      })
    }

    if (
      url.origin === new URL(issuer).origin &&
      url.pathname === '/api/v1/revocation/check'
    ) {
      const authHeader = request.headers.get('authorization') || ''
      if (!verifyBasicAuth(authHeader)) {
        return new Response('Unauthorized', { status: 401 })
      }
      const body = (await request.json()) as Record<string, unknown>
      revocationRequests.push(body)
      if (revocationHandler) {
        return revocationHandler(body, request)
      }
      return Response.json({
        checkedAt: new Date().toISOString(),
        subjects: [],
        sessions: [],
      })
    }

    if (avatarHandler) {
      return avatarHandler(url, init)
    }

    return new Response(`Mock Identra 404: ${url.toString()}`, { status: 404 })
  }

  return {
    issuer,
    clientId,
    clientSecret,
    publicJwk: defaultPublicJwk,
    mockFetch,
    authorize,
    signEs256Jwt,
    signLogoutToken,
    signWebhook,
    setJwksKeys: (keys: Record<string, unknown>[]) => {
      jwksKeys = keys
    },
    resetJwks: () => {
      jwksKeys = [defaultPublicJwk]
    },
    setDiscoveryOverride: (override: Record<string, unknown> | null) => {
      discoveryOverride = override
    },
    setFailDiscoveryStatus: (status: number | null) => {
      failDiscoveryStatus = status
    },
    setRevocationHandler: (
      fn:
        | ((
            body: Record<string, unknown>,
            req: Request,
          ) => Response | Promise<Response>)
        | null,
    ) => {
      revocationHandler = fn
    },
    setAvatarHandler: (
      fn:
        | ((url: URL, init?: RequestInit) => Response | Promise<Response>)
        | null,
    ) => {
      avatarHandler = fn
    },
    stats: () => ({
      userInfoCalls,
      tokenCalls,
      revocationRequests: [...revocationRequests],
    }),
  }
}

class CookieJar {
  private cookies = new Map<string, string>()

  capture(response: Response) {
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(';')[0] ?? ''
      const idx = pair.indexOf('=')
      if (idx <= 0) continue
      const name = pair.slice(0, idx).trim()
      const value = pair.slice(idx + 1).trim()
      if (!value || /max-age=0/i.test(raw)) {
        this.cookies.delete(name)
      } else {
        this.cookies.set(name, value)
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  get(name: string): string | undefined {
    return this.cookies.get(name)
  }

  set(name: string, value: string) {
    this.cookies.set(name, value)
  }

  clone(): CookieJar {
    const copy = new CookieJar()
    for (const [k, v] of this.cookies.entries()) {
      copy.cookies.set(k, v)
    }
    return copy
  }

  clear() {
    this.cookies.clear()
  }
}

async function createMiniflareD1() {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: '2026-10-26',
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ['DB'],
    }),
  )
  try {
    const db = (await mf.getD1Database('DB')) as unknown as PlatformD1
    const migrationsDir = new URL(
      '../packages/platform/migrations/',
      import.meta.url,
    )
    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith('.sql'))
      .sort()
    assert.ok(
      files.includes('0052_identra_sso.sql'),
      'Migration 0052_identra_sso.sql must exist',
    )
    for (const file of files) {
      const sql = await readFile(new URL(file, migrationsDir), 'utf8')
      for (const statement of splitSqlQuery(sql.replace(/^--.*$/gm, ''))
        .map((s) => s.trim())
        .filter(Boolean)) {
        await db.prepare(statement).run()
      }
    }
    // Admin-managed tables (matching tests/social-login.test.ts).
    await db
      .prepare(
        'CREATE TABLE IF NOT EXISTS platform_admin_roles(user_id INTEGER PRIMARY KEY,role TEXT)',
      )
      .run()
    await db
      .prepare(
        'CREATE TABLE IF NOT EXISTS platform_admin_audit(id TEXT PRIMARY KEY,actor_id INTEGER,action TEXT,target TEXT,reason TEXT,before_json TEXT,after_json TEXT,created_at INTEGER)',
      )
      .run()
    return { mf, db }
  } catch (error) {
    await mf.dispose()
    throw error
  }
}

async function createCloudIdentraHarness() {
  const sdk = await loadSdkModules()
  const { mf, db } = await createMiniflareD1()

  const authSecret = `auth_${randomBytes(24).toString('hex')}`
  const storageSecret = `stor_${randomBytes(24).toString('hex')}`
  const runtimeConfig = {
    platform: {
      portalOrigin: PORTAL_ORIGIN,
      secret: authSecret,
      storageSecret,
      emailFrom: 'verify@noreply.chronoframe.art',
      identraAllowInsecureHttp: '',
      identraEncryptionKey: '',
    },
    public: {
      siteBaseDomain: 'chronoframe.site',
      defaultDomainsReady: 'false',
    },
  }

  const sentMails: {
    to: string
    subject: string
    text: string
    html?: string
  }[] = []
  const emailBinding = {
    send: async (msg: {
      to: string
      subject: string
      text: string
      html?: string
    }) => {
      sentMails.push(msg)
      return { messageId: `msg_${randomBytes(8).toString('hex')}` }
    },
  }

  const cloudAccount = async (event: h3.H3Event) => {
    if (!event.context.cloudAccountAuth) {
      event.context.cloudAccountAuth = createAccountAuth(
        db as unknown as Parameters<typeof createAccountAuth>[0],
        {
          portalOrigin: runtimeConfig.platform.portalOrigin,
          secret: runtimeConfig.platform.secret,
          emailFrom: runtimeConfig.platform.emailFrom,
        },
        emailBinding,
      )
    }
    return event.context.cloudAccountAuth as ReturnType<
      typeof createAccountAuth
    >
  }

  const requirePlatformSession = async (
    event: h3.H3Event,
    cfg: { portalOrigin: string; secret: string },
  ) => {
    platformRuntime.platformPortalOrigin(event, cfg.portalOrigin)
    const session = await platformRuntime.platformSession(event, cfg.secret)
    if (!session) {
      throw h3.createError({
        statusCode: 401,
        statusMessage: 'Platform session required',
      })
    }
    return session
  }

  const siteManagementBody = async (event: h3.H3Event, limit = 4096) => {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 131072 ||
      !h3.getHeader(event, 'content-type')?.startsWith('application/json') ||
      Number(h3.getHeader(event, 'content-length')) > limit
    ) {
      throw h3.createError({ statusCode: 400 })
    }
    const cfReq = event.context.cloudflare?.request as Request | undefined
    if (cfReq && event.method === 'DELETE') {
      if (cfReq.bodyUsed) throw h3.createError({ statusCode: 400 })
      return readSiteBody(cfReq.body, limit)
    }
    return readSiteBody(h3.getRequestWebStream(event), limit)
  }

  function loadRouteModule(relativePath: string): h3.EventHandler {
    const source = readFileSync(
      new URL(`../${relativePath}`, import.meta.url),
      'utf8',
    )
    const code = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText

    const resolveDep = (specifier: string): unknown => {
      if (specifier === 'h3') return h3
      if (specifier === '@uniiem/identra/constants') return sdk.constants
      if (specifier === '@uniiem/identra/errors') return sdk.errors
      if (specifier === '@uniiem/identra/oidc') return sdk.oidc
      if (specifier === '@uniiem/identra/webhooks') return sdk.webhooks
      if (specifier === '@chronoframe/contracts/identra-sso')
        return identraContracts
      if (specifier === '@chronoframe/contracts/processor')
        return processorContracts
      if (specifier === '@chronoframe/platform/identra-sso')
        return identraPlatform
      if (specifier.endsWith('/social-login')) return socialLoginPlatform
      if (specifier.endsWith('/account-connections'))
        return accountConnectionsPlatform
      if (specifier.endsWith('/account-activity'))
        return accountActivityPlatform
      if (specifier.endsWith('/mail')) return mailPlatform
      if (specifier.endsWith('/platform/runtime')) return platformRuntime
      if (specifier.endsWith('/platform/email')) return platformEmail
      if (specifier.endsWith('/platform/context'))
        return { requirePlatformSession }
      if (specifier.endsWith('/utils/identra')) return identraUtils
      if (specifier.endsWith('/utils/identra-totp')) return identraTotpUtils
      if (specifier.endsWith('/utils/identra-avatar')) return identraAvatarUtils
      if (specifier.endsWith('/utils/identra-webhook'))
        return identraWebhookUtils
      if (specifier.endsWith('/utils/account-routes')) return accountRoutes
      if (specifier.endsWith('/utils/cloud-account')) return { cloudAccount }
      if (specifier.endsWith('/utils/site-management'))
        return { siteManagementBody }
      throw new Error(
        `Unexpected import "${specifier}" in test route loader for ${relativePath}`,
      )
    }

    const mod: { exports: Record<string, unknown> } = { exports: {} }
    const fn = new Function(
      'exports',
      'module',
      'require',
      'useRuntimeConfig',
      'defineEventHandler',
      'setResponseHeader',
      'getRequestURL',
      'createError',
      code,
    )
    fn(
      mod.exports,
      mod,
      resolveDep,
      () => runtimeConfig,
      h3.defineEventHandler,
      h3.setResponseHeader,
      h3.getRequestURL,
      h3.createError,
    )
    return mod.exports.default as h3.EventHandler
  }

  let nextBatchFailure: Error | null = null
  let beforeInsertLinkOnce: (() => Promise<void>) | null = null
  const routeDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'batch') {
        return async (statements: D1Statement[]) => {
          if (nextBatchFailure) {
            const error = nextBatchFailure
            nextBatchFailure = null
            throw error
          }
          return target.batch(statements)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          if (
            !beforeInsertLinkOnce ||
            !sql.includes('INSERT INTO identra_identity_links')
          ) {
            return stmt
          }
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === 'bind') {
                return (...values: (string | number | null)[]) => {
                  const bound = sTarget.bind(...values)
                  return new Proxy(bound, {
                    get(bTarget, bProp, bReceiver) {
                      if (bProp === 'first') {
                        return async <T>() => {
                          if (beforeInsertLinkOnce) {
                            const hook = beforeInsertLinkOnce
                            beforeInsertLinkOnce = null
                            await hook()
                          }
                          return bTarget.first<T>()
                        }
                      }
                      const bVal = Reflect.get(bTarget, bProp, bReceiver)
                      return typeof bVal === 'function'
                        ? bVal.bind(bTarget)
                        : bVal
                    },
                  })
                }
              }
              const sVal = Reflect.get(sTarget, sProp, sReceiver)
              return typeof sVal === 'function' ? sVal.bind(sTarget) : sVal
            },
          })
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  const requestStore = new AsyncLocalStorage<{ request: Request }>()
  const app = h3.createApp()

  app.use(
    h3.defineEventHandler((event) => {
      const store = requestStore.getStore()
      event.context.cloudflare = {
        env: { DB: routeDb, EMAIL: emailBinding },
        request: store?.request,
      }
    }),
  )
  app.use(loadRouteModule('apps/cloud/server/middleware/00-account-session.ts'))
  app.use(loadRouteModule('apps/cloud/server/middleware/platform-boundary.ts'))

  const router = h3.createRouter()
  router.get(
    '/api/auth/status',
    loadRouteModule('apps/cloud/server/api/auth/status.get.ts'),
  )
  router.get(
    '/api/auth/identra/config',
    loadRouteModule('apps/cloud/server/api/auth/identra/config.get.ts'),
  )
  router.get(
    '/api/auth/identra/login',
    loadRouteModule('apps/cloud/server/api/auth/identra/login.get.ts'),
  )
  router.get(
    '/api/auth/identra/link',
    loadRouteModule('apps/cloud/server/api/auth/identra/link.get.ts'),
  )
  router.get(
    '/api/auth/identra/callback',
    loadRouteModule('apps/cloud/server/api/auth/identra/callback.get.ts'),
  )
  router.get(
    '/api/auth/identra/onboarding/:token',
    loadRouteModule(
      'apps/cloud/server/api/auth/identra/onboarding/[token].get.ts',
    ),
  )
  router.post(
    '/api/auth/identra/onboarding/send-code',
    loadRouteModule(
      'apps/cloud/server/api/auth/identra/onboarding/send-code.post.ts',
    ),
  )
  router.post(
    '/api/auth/identra/complete-onboarding',
    loadRouteModule(
      'apps/cloud/server/api/auth/identra/complete-onboarding.post.ts',
    ),
  )
  router.get(
    '/api/auth/identra/link/status',
    loadRouteModule('apps/cloud/server/api/auth/identra/link/status.get.ts'),
  )
  router.delete(
    '/api/auth/identra/link',
    loadRouteModule('apps/cloud/server/api/auth/identra/link.delete.ts'),
  )
  router.post(
    '/api/auth/identra/sync-avatar',
    loadRouteModule('apps/cloud/server/api/auth/identra/sync-avatar.post.ts'),
  )
  router.post(
    '/api/auth/identra/prepare-logout',
    loadRouteModule(
      'apps/cloud/server/api/auth/identra/prepare-logout.post.ts',
    ),
  )
  router.post(
    '/api/auth/identra/backchannel-logout',
    loadRouteModule(
      'apps/cloud/server/api/auth/identra/backchannel-logout.post.ts',
    ),
  )
  router.post(
    '/api/auth/identra/webhook',
    loadRouteModule('apps/cloud/server/api/auth/identra/webhook.post.ts'),
  )
  app.use(router)

  const webHandler = h3.toWebHandler(app)

  let requestSeq = 1
  const createAuth = () =>
    createAccountAuth(
      db as unknown as Parameters<typeof createAccountAuth>[0],
      {
        portalOrigin: runtimeConfig.platform.portalOrigin,
        secret: runtimeConfig.platform.secret,
        emailFrom: runtimeConfig.platform.emailFrom,
      },
      emailBinding,
    )

  async function request(
    pathOrUrl: string,
    opts?: {
      method?: string
      headers?: Record<string, string>
      body?: string | Uint8Array | Record<string, unknown>
      jar?: CookieJar
      includeOrigin?: boolean
    },
  ): Promise<Response> {
    const url = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${PORTAL_ORIGIN}${pathOrUrl}`
    const method = (opts?.method ?? 'GET').toUpperCase()
    const headers = new Headers(opts?.headers)
    if (
      opts?.includeOrigin !== false &&
      method !== 'GET' &&
      !headers.has('origin')
    ) {
      headers.set('origin', PORTAL_ORIGIN)
    }
    if (!headers.has('cf-connecting-ip')) {
      headers.set('cf-connecting-ip', `198.51.100.${(requestSeq++ % 250) + 1}`)
    }
    if (opts?.jar) {
      const cookieHeader = opts.jar.header()
      if (cookieHeader) headers.set('cookie', cookieHeader)
    }
    let bodyInit: string | Uint8Array | undefined
    if (opts?.body !== undefined) {
      if (typeof opts.body === 'string' || opts.body instanceof Uint8Array) {
        bodyInit = opts.body
      } else {
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json')
        }
        bodyInit = JSON.stringify(opts.body)
      }
    }
    const req = new Request(url, {
      method,
      headers,
      ...(bodyInit !== undefined ? { body: bodyInit } : {}),
    })
    const clonedForCf = req.clone()
    const res = await requestStore.run({ request: clonedForCf }, () =>
      webHandler(req),
    )
    opts?.jar?.capture(res)
    return res
  }

  async function authApi(
    path: string,
    opts?: {
      method?: string
      body?: Record<string, unknown>
      jar?: CookieJar
    },
  ): Promise<{ response: Response; data: unknown }> {
    const auth = createAuth()
    const method = opts?.method ?? (opts?.body ? 'POST' : 'GET')
    const headers: Record<string, string> = {
      origin: PORTAL_ORIGIN,
      'content-type': 'application/json',
      'cf-connecting-ip': `198.51.100.${(requestSeq++ % 250) + 1}`,
    }
    if (opts?.jar) {
      const cookie = opts.jar.header()
      if (cookie) headers.cookie = cookie
    }
    const response = await auth.handler(
      new Request(`${PORTAL_ORIGIN}/api/auth${path}`, {
        method,
        headers,
        ...(opts?.body ? { body: JSON.stringify(opts.body) } : {}),
      }),
    )
    opts?.jar?.capture(response)
    const text = await response.text()
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
    return { response, data }
  }

  async function seedRootAdmin(userId = 1, email = 'root@chronoframe.art') {
    await db
      .prepare(
        'INSERT OR IGNORE INTO platform_users(id,email,name,email_verified,created_at,updated_at) VALUES(?,?,?,1,?,?)',
      )
      .bind(userId, email, 'Root Admin', Date.now(), Date.now())
      .run()
    await db
      .prepare(
        "INSERT OR REPLACE INTO platform_admin_roles(user_id,role) VALUES(?,'root')",
      )
      .bind(userId)
      .run()
    return { userId, role: 'root' as const }
  }

  async function enableIdentraSso(overrides?: {
    mode?: 'optional' | 'primary'
    issuerUrl?: string
    clientId?: string
    clientSecret?: string
    webhookSecret?: string
    buttonLabel?: string
    enabled?: boolean
  }) {
    const actor = await seedRootAdmin()
    const current = await identraSsoAdminConfig(
      db,
      storageSecret,
      PORTAL_ORIGIN,
    )
    return saveIdentraSsoConfig(
      db,
      storageSecret,
      actor,
      {
        enabled: overrides?.enabled ?? true,
        mode: overrides?.mode ?? 'optional',
        issuerUrl: overrides?.issuerUrl ?? ISSUER_URL,
        clientId: overrides?.clientId ?? CLIENT_ID,
        clientSecret: overrides?.clientSecret ?? CLIENT_SECRET,
        webhookSecret:
          overrides?.webhookSecret ??
          `${WEBHOOK_SECRET_CURRENT}\n${WEBHOOK_SECRET_PREVIOUS}`,
        buttonLabel: overrides?.buttonLabel ?? 'Uniiem ID',
        revision: current.revision,
        reason: 'Configure Identra SSO for integration test',
      },
      PORTAL_ORIGIN,
    )
  }

  async function createVerifiedLocalUser(input: {
    email: string
    password?: string
    name?: string
    totp?: boolean
    emailTwoFactor?: boolean
  }) {
    const jar = new CookieJar()
    const name = input.name ?? 'Local User'
    let userId: number
    let totpUri: string | null = null
    let backupCodes: string[] = []

    if (input.password) {
      const signup = await authApi('/sign-up/email', {
        body: { email: input.email, password: input.password, name },
        jar,
      })
      assert.equal(signup.response.status, 200, JSON.stringify(signup.data))
      const otp = sentMails.at(-1)!.text.match(/\b[0-9]{6}\b/)![0]
      const verify = await authApi('/email-otp/verify-email', {
        body: { email: input.email, otp },
        jar,
      })
      assert.equal(verify.response.status, 200, JSON.stringify(verify.data))
      const sess = await authApi('/get-session', { jar })
      const sessData = asRecord(sess.data, 'get-session response')
      const sessUser = asRecord(sessData.user, 'get-session user')
      userId = Number(sessUser.id)

      if (input.totp) {
        const enableTotp = await authApi('/two-factor/enable', {
          body: { password: input.password, method: 'totp' },
          jar,
        })
        assert.equal(
          enableTotp.response.status,
          200,
          JSON.stringify(enableTotp.data),
        )
        const totpData = asRecord(enableTotp.data, 'two-factor/enable totp')
        assert.equal(typeof totpData.totpURI, 'string')
        totpUri = totpData.totpURI as string
        backupCodes = asStringArray(totpData.backupCodes, 'totp backupCodes')
        const verifyTotp = await authApi('/two-factor/verify-totp', {
          body: { code: generateTotpFromUri(totpUri) },
          jar,
        })
        assert.equal(
          verifyTotp.response.status,
          200,
          JSON.stringify(verifyTotp.data),
        )
      }

      if (input.emailTwoFactor) {
        const enableOtp = await authApi('/two-factor/enable', {
          body: { password: input.password, method: 'otp' },
          jar,
        })
        assert.equal(
          enableOtp.response.status,
          200,
          JSON.stringify(enableOtp.data),
        )
        const otpData = asRecord(enableOtp.data, 'two-factor/enable otp')
        if (!backupCodes.length && Array.isArray(otpData.backupCodes)) {
          backupCodes = asStringArray(otpData.backupCodes, 'otp backupCodes')
        }
      }
    } else {
      const now = Date.now()
      const row = await db
        .prepare(
          'INSERT INTO platform_users(email,name,email_verified,created_at,updated_at) VALUES(?,?,1,?,?) RETURNING id',
        )
        .bind(input.email.toLowerCase(), name, now, now)
        .first<{ id: number }>()
      userId = row!.id

      // Sign in via email OTP so Better Auth can enroll TOTP/email 2FA cleanly if requested.
      await authApi('/email-otp/send-verification-otp', {
        body: { email: input.email, type: 'sign-in' },
        jar,
      })
      const otp = sentMails.at(-1)!.text.match(/\b[0-9]{6}\b/)![0]
      const signInRes = await authApi('/sign-in/email-otp', {
        body: { email: input.email, otp },
        jar,
      })
      assert.equal(
        signInRes.response.status,
        200,
        JSON.stringify(signInRes.data),
      )

      if (input.totp) {
        const enableTotp = await authApi('/two-factor/enable', {
          body: { method: 'totp' },
          jar,
        })
        assert.equal(
          enableTotp.response.status,
          200,
          JSON.stringify(enableTotp.data),
        )
        const totpData = asRecord(
          enableTotp.data,
          'passwordless two-factor/enable totp',
        )
        assert.equal(typeof totpData.totpURI, 'string')
        totpUri = totpData.totpURI as string
        backupCodes = asStringArray(
          totpData.backupCodes,
          'passwordless totp backupCodes',
        )
        const verifyTotp = await authApi('/two-factor/verify-totp', {
          body: { code: generateTotpFromUri(totpUri) },
          jar,
        })
        assert.equal(
          verifyTotp.response.status,
          200,
          JSON.stringify(verifyTotp.data),
        )
      }

      if (input.emailTwoFactor) {
        const enableOtp = await authApi('/two-factor/enable', {
          body: { method: 'otp' },
          jar,
        })
        assert.equal(
          enableOtp.response.status,
          200,
          JSON.stringify(enableOtp.data),
        )
      }
    }

    return { userId, jar, totpUri, backupCodes }
  }

  return {
    mf,
    db,
    authSecret,
    storageSecret,
    runtimeConfig,
    sentMails,
    emailBinding,
    request,
    authApi,
    createAuth,
    seedRootAdmin,
    enableIdentraSso,
    createVerifiedLocalUser,
    setNextBatchFailure: (error: Error | null) => {
      nextBatchFailure = error
    },
    setBeforeInsertLinkOnce: (hook: (() => Promise<void>) | null) => {
      beforeInsertLinkOnce = hook
    },
    dispose: async () => {
      setIdentraFetchForTest(null)
      clearIdentraClientCacheForTest()
      await mf.dispose()
    },
  }
}

/* ========================================================================== */
/* 1. Contracts & Crypto                                                      */
/* ========================================================================== */

test('1. Contracts & crypto: AES-256-GCM envelope parity, helpers, and loopback vs non-loopback HTTP policy', async () => {
  const sdk = await loadSdkModules()
  const secret = 'chronoframe-identra-master-encryption-secret-0123456789'
  const cipher = await identraSecretCipher(secret)

  // Empty string preservation
  assert.equal(await cipher.encrypt(''), '')
  assert.equal(await cipher.decrypt(''), '')

  // Round-trip + unique IV per encryption
  const plaintext = 'sec_live_super_secret_value_!@#$%^&*()'
  const enc1 = await cipher.encrypt(plaintext)
  const enc2 = await cipher.encrypt(plaintext)
  assert.notEqual(enc1, enc2)
  assert.match(enc1, /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/)
  assert.equal(await cipher.decrypt(enc1), plaintext)
  assert.equal(await cipher.decrypt(enc2), plaintext)

  // Wire-level cross-check with Node crypto.hkdfSync + aes-256-gcm
  const derivedKey = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('chronoframe-identra-sso-v1', 'utf8'),
      Buffer.from('chronoframe:identra:secrets:v1', 'utf8'),
      32,
    ),
  )
  const [, ivB64, tagB64, ctB64] = enc1.split(':')
  const iv = Buffer.from(ivB64!, 'base64')
  const tag = Buffer.from(tagB64!, 'base64')
  const ct = Buffer.from(ctB64!, 'base64')
  assert.equal(iv.length, 12)
  assert.equal(tag.length, 16)
  const decipher = createDecipheriv('aes-256-gcm', derivedKey, iv)
  decipher.setAuthTag(tag)
  const nodeDecrypted = Buffer.concat([
    decipher.update(ct),
    decipher.final(),
  ]).toString('utf8')
  assert.equal(nodeDecrypted, plaintext)

  // Reverse direction: Node-encrypted envelope decrypted by Web Crypto cipher
  const nodeIv = randomBytes(12)
  const nodeCipher = createCipheriv('aes-256-gcm', derivedKey, nodeIv)
  const nodeCt = Buffer.concat([
    nodeCipher.update('node-created-secret', 'utf8'),
    nodeCipher.final(),
  ])
  const nodeTag = nodeCipher.getAuthTag()
  const nodeEnvelope = `v1:${nodeIv.toString('base64')}:${nodeTag.toString('base64')}:${nodeCt.toString('base64')}`
  assert.equal(await cipher.decrypt(nodeEnvelope), 'node-created-secret')

  // Wrong key, tampered envelope, short secret rejections
  const wrongCipher = await identraSecretCipher(
    'different-master-encryption-secret-abcdefghijklmnopqrstuvwxyz',
  )
  await assert.rejects(wrongCipher.decrypt(enc1))
  await assert.rejects(cipher.decrypt('v2:abc:def:ghi'))
  await assert.rejects(cipher.decrypt(`${enc1.slice(0, -2)}AA`))
  await assert.rejects(identraSecretCipher('too-short'))

  // maskIdentraSecret
  assert.equal(maskIdentraSecret(''), '')
  assert.equal(maskIdentraSecret('   '), '')
  assert.equal(maskIdentraSecret('abcd1234'), '••••34')
  assert.equal(maskIdentraSecret('sec_1234567890abcd'), 'sec_••••abcd')

  // parseIdentraWebhookSecrets
  assert.deepEqual(parseIdentraWebhookSecrets(''), [])
  assert.deepEqual(
    parseIdentraWebhookSecrets(' whk_one , whk_two\nwhk_one\r\n  whk_three  '),
    ['whk_one', 'whk_two', 'whk_three'],
  )

  // trimTrailingSlashes & URL helpers
  assert.equal(trimTrailingSlashes(''), '')
  assert.equal(trimTrailingSlashes('///'), '')
  assert.equal(
    trimTrailingSlashes('https://id.uniiem.com///'),
    'https://id.uniiem.com',
  )
  assert.equal(
    trimTrailingSlashes('https://id.uniiem.com/tenant'),
    'https://id.uniiem.com/tenant',
  )
  assert.equal(
    normalizeIdentraIssuerUrl('  https://id.uniiem.com/tenant///  '),
    'https://id.uniiem.com/tenant',
  )
  assert.equal(
    resolveIdentraExternalAvatarUrl('  https://id.uniiem.com///  ', 'usr_123'),
    'https://id.uniiem.com/api/v1/avatars/usr_123',
  )

  // identraSsoEndpoints
  assert.deepEqual(identraSsoEndpoints('https://app.chronoframe.art///'), {
    redirectUri: 'https://app.chronoframe.art/api/auth/identra/callback',
    postLogoutRedirectUri: 'https://app.chronoframe.art/',
    backchannelLogoutUri:
      'https://app.chronoframe.art/api/auth/identra/backchannel-logout',
    webhookUrl: 'https://app.chronoframe.art/api/auth/identra/webhook',
  })
  assert.deepEqual(identraSsoEndpoints('  app.chronoframe.art///  '), {
    redirectUri: 'app.chronoframe.art/api/auth/identra/callback',
    postLogoutRedirectUri: 'app.chronoframe.art/',
    backchannelLogoutUri:
      'app.chronoframe.art/api/auth/identra/backchannel-logout',
    webhookUrl: 'app.chronoframe.art/api/auth/identra/webhook',
  })

  // shouldAllowInsecureIdentraRequests + IdentraConfigError('INSECURE_URL')
  assert.equal(
    shouldAllowInsecureIdentraRequests(['http://localhost:3100']),
    true,
  )
  assert.equal(
    shouldAllowInsecureIdentraRequests(['http://127.0.0.1:3100']),
    true,
  )
  assert.equal(shouldAllowInsecureIdentraRequests(['http://[::1]:3100']), true)
  assert.equal(
    shouldAllowInsecureIdentraRequests(['https://id.example.com']),
    false,
  )
  assert.equal(
    shouldAllowInsecureIdentraRequests(['http://id.example.com']),
    false,
  )
  assert.equal(
    shouldAllowInsecureIdentraRequests([
      'http://localhost:3100',
      'http://id.example.com',
    ]),
    false,
  )
  assert.equal(
    shouldAllowInsecureIdentraRequests(['http://id.example.com'], 'true'),
    true,
  )

  const insecureRuntime: identraPlatform.IdentraSsoRuntimeConfig = {
    enabled: true,
    mode: 'optional',
    issuerUrl: 'http://id.example.com',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    webhookSecret: '',
    webhookSecrets: [],
    buttonLabel: 'Uniiem ID',
    revision: 2,
    updatedAt: null,
    updatedBy: 1,
    isRuntimeConfigured: true,
  }
  await assert.rejects(
    getIdentraClient(insecureRuntime, { portalOrigin: PORTAL_ORIGIN }),
    (error: unknown) =>
      error instanceof sdk.errors.IdentraConfigError &&
      error.code === 'INSECURE_URL',
  )
  const allowedInsecureClient = await getIdentraClient(insecureRuntime, {
    portalOrigin: PORTAL_ORIGIN,
    allowInsecureEnv: 'true',
  })
  assert.equal(allowedInsecureClient.issuer, 'http://id.example.com')

  const loopbackClient = await getIdentraClient(
    { ...insecureRuntime, issuerUrl: 'http://127.0.0.1:3100' },
    { portalOrigin: 'http://localhost:3001' },
  )
  assert.equal(loopbackClient.issuer, 'http://127.0.0.1:3100')
})

/* ========================================================================== */
/* 2. Admin DB Config & Connectivity Probe                                    */
/* ========================================================================== */

test('2. Admin DB config & connectivity probe: root-only, optimistic revision, secret retention/clearing, redacted audit, fail-closed, JWKS probe', async () => {
  const { mf, db } = await createMiniflareD1()
  const provider = createMockIdentraProvider()
  try {
    const secret = `enc_${randomBytes(24).toString('hex')}`
    await db
      .prepare(
        "INSERT INTO platform_users(id,email,name,email_verified,created_at,updated_at) VALUES(1,'root@example.com','Root',1,1,1),(2,'admin@example.com','Admin',1,1,1)",
      )
      .run()
    await db
      .prepare(
        "INSERT INTO platform_admin_roles(user_id,role) VALUES(1,'root'),(2,'admin')",
      )
      .run()

    // Singleton default state
    const initialAdmin = await identraSsoAdminConfig(db, secret, PORTAL_ORIGIN)
    assert.equal(initialAdmin.enabled, false)
    assert.equal(initialAdmin.mode, 'optional')
    assert.equal(initialAdmin.revision, 1)
    assert.equal(initialAdmin.hasClientSecret, false)
    assert.equal(initialAdmin.hasWebhookSecret, false)
    assert.equal(
      initialAdmin.redirectUri,
      `${PORTAL_ORIGIN}/api/auth/identra/callback`,
    )

    // Non-root actor rejected (403)
    await assert.rejects(
      saveIdentraSsoConfig(
        db,
        secret,
        { userId: 2, role: 'admin' },
        {
          enabled: true,
          mode: 'optional',
          issuerUrl: ISSUER_URL,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          webhookSecret: WEBHOOK_SECRET_CURRENT,
          buttonLabel: 'Uniiem ID',
          revision: 1,
          reason: 'Attempted non-root save',
        },
        PORTAL_ORIGIN,
      ),
      { status: 403 },
    )

    // Root save succeeds, encrypts secrets, increments revision, and writes redacted audit
    const saved = await saveIdentraSsoConfig(
      db,
      secret,
      { userId: 1, role: 'root' },
      {
        enabled: true,
        mode: 'primary',
        issuerUrl: `${ISSUER_URL}/`,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        webhookSecret: `${WEBHOOK_SECRET_CURRENT}\n${WEBHOOK_SECRET_PREVIOUS}`,
        buttonLabel: '  Uniiem Studio ID  ',
        revision: 1,
        reason: 'Enable Uniiem ID SSO',
      },
      PORTAL_ORIGIN,
    )
    assert.equal(saved.enabled, true)
    assert.equal(saved.mode, 'primary')
    assert.equal(saved.issuerUrl, ISSUER_URL)
    assert.equal(saved.buttonLabel, 'Uniiem Studio ID')
    assert.equal(saved.revision, 2)
    assert.equal(saved.hasClientSecret, true)
    assert.equal(saved.hasWebhookSecret, true)
    assert.equal(saved.clientSecretMasked, maskIdentraSecret(CLIENT_SECRET))
    assert.equal(
      saved.webhookSecretMasked,
      maskIdentraSecret(WEBHOOK_SECRET_CURRENT),
    )
    assert.ok(!JSON.stringify(saved).includes(CLIENT_SECRET))
    assert.ok(!JSON.stringify(saved).includes(WEBHOOK_SECRET_CURRENT))

    const rawRow = await db
      .prepare(
        "SELECT client_secret_enc, webhook_secret_enc FROM identra_sso_config WHERE id='default'",
      )
      .first<{ client_secret_enc: string; webhook_secret_enc: string }>()
    assert.ok(rawRow)
    assert.ok(!rawRow.client_secret_enc.includes(CLIENT_SECRET))
    assert.ok(!rawRow.webhook_secret_enc.includes(WEBHOOK_SECRET_CURRENT))

    // Optimistic revision conflict -> 409
    await assert.rejects(
      saveIdentraSsoConfig(
        db,
        secret,
        { userId: 1, role: 'root' },
        {
          enabled: true,
          mode: 'optional',
          issuerUrl: ISSUER_URL,
          clientId: CLIENT_ID,
          buttonLabel: 'Uniiem ID',
          revision: 1,
          reason: 'Stale revision write',
        },
        PORTAL_ORIGIN,
      ),
      { status: 409 },
    )

    // Blank secret preserves existing ciphertext
    const preserved = await saveIdentraSsoConfig(
      db,
      secret,
      { userId: 1, role: 'root' },
      {
        enabled: true,
        mode: 'optional',
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clientSecret: '',
        webhookSecret: '',
        buttonLabel: 'Uniiem ID',
        revision: 2,
        reason: 'Switch to optional preserving secrets',
      },
      PORTAL_ORIGIN,
    )
    assert.equal(preserved.revision, 3)
    const afterPreserveRow = await db
      .prepare(
        "SELECT client_secret_enc, webhook_secret_enc FROM identra_sso_config WHERE id='default'",
      )
      .first<{ client_secret_enc: string; webhook_secret_enc: string }>()
    assert.ok(afterPreserveRow)
    assert.equal(afterPreserveRow.client_secret_enc, rawRow.client_secret_enc)
    assert.equal(afterPreserveRow.webhook_secret_enc, rawRow.webhook_secret_enc)

    // clearWebhookSecret and clearClientSecret clear stored ciphertexts
    const clearedWebhook = await saveIdentraSsoConfig(
      db,
      secret,
      { userId: 1, role: 'root' },
      {
        enabled: true,
        mode: 'optional',
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clearWebhookSecret: true,
        buttonLabel: 'Uniiem ID',
        revision: 3,
        reason: 'Clear webhook secret',
      },
      PORTAL_ORIGIN,
    )
    assert.equal(clearedWebhook.hasWebhookSecret, false)
    assert.equal(clearedWebhook.webhookSecretMasked, '')
    assert.equal(clearedWebhook.hasClientSecret, true)

    await assert.rejects(
      saveIdentraSsoConfig(
        db,
        secret,
        { userId: 1, role: 'root' },
        {
          enabled: true,
          mode: 'optional',
          issuerUrl: ISSUER_URL,
          clientId: CLIENT_ID,
          clearClientSecret: true,
          buttonLabel: 'Uniiem ID',
          revision: 4,
          reason: 'Cannot stay enabled with cleared secret',
        },
        PORTAL_ORIGIN,
      ),
      { status: 400 },
    )

    const clearedClient = await saveIdentraSsoConfig(
      db,
      secret,
      { userId: 1, role: 'root' },
      {
        enabled: false,
        mode: 'optional',
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clearClientSecret: true,
        buttonLabel: 'Uniiem ID',
        revision: 4,
        reason: 'Disable and clear client secret',
      },
      PORTAL_ORIGIN,
    )
    assert.equal(clearedClient.hasClientSecret, false)
    assert.equal(clearedClient.clientSecretMasked, '')

    // Redacted platform_admin_audit rows exist and never contain plaintext secrets
    const auditRows = (await db
      .prepare(
        "SELECT json_group_array(json_object('action',action,'before',before_json,'after',after_json)) AS rows FROM platform_admin_audit",
      )
      .first()) as { rows: string }
    assert.ok(auditRows.rows.includes('identra-sso-save'))
    assert.ok(!auditRows.rows.includes(CLIENT_SECRET))
    assert.ok(!auditRows.rows.includes(WEBHOOK_SECRET_CURRENT))
    assert.ok(!auditRows.rows.includes('v1:'))

    // Fail-closed on corrupt client or webhook ciphertext
    await db
      .prepare(
        "UPDATE identra_sso_config SET enabled=1, client_secret_enc='v1:corrupt:bad:cipher' WHERE id='default'",
      )
      .run()
    const corruptRuntime = await identraSsoRuntimeConfig(db, secret)
    assert.equal(corruptRuntime.enabled, false)
    assert.equal(corruptRuntime.isRuntimeConfigured, false)
    const corruptPublic = await identraSsoPublicConfig(db, secret)
    assert.equal(corruptPublic.enabled, false)

    await assert.rejects(
      saveIdentraSsoConfig(
        db,
        secret,
        { userId: 1, role: 'root' },
        {
          enabled: true,
          mode: 'optional',
          issuerUrl: ISSUER_URL,
          clientId: CLIENT_ID,
          clientSecret: '',
          buttonLabel: 'Uniiem ID',
          revision: 5,
          reason: 'Try enabling with unreadable stored secret',
        },
        PORTAL_ORIGIN,
      ),
      { status: 400 },
    )

    // Corrupt preserved webhook secret also rejected when enabling without replacement
    await db
      .prepare(
        "UPDATE identra_sso_config SET webhook_secret_enc='v1:corrupt:bad:webhook' WHERE id='default'",
      )
      .run()
    await assert.rejects(
      saveIdentraSsoConfig(
        db,
        secret,
        { userId: 1, role: 'root' },
        {
          enabled: true,
          mode: 'optional',
          issuerUrl: ISSUER_URL,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          webhookSecret: '',
          buttonLabel: 'Uniiem ID',
          revision: 5,
          reason: 'Try enabling with unreadable preserved webhook secret',
        },
        PORTAL_ORIGIN,
      ),
      { status: 400 },
    )

    // testIdentraSsoConnection: succeeds with ES256 JWKS key
    const okProbe = await testIdentraSsoConnection(
      {
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      },
      { fetch: provider.mockFetch },
    )
    assert.equal(okProbe.ok, true)
    assert.equal(okProbe.issuer, ISSUER_URL)
    assert.equal(okProbe.es256KeyCount, 1)
    assert.equal(okProbe.backchannelLogoutSupported, true)
    assert.equal(
      okProbe.endSessionEndpoint,
      `${ISSUER_URL}/api/auth/oauth2/end-session`,
    )

    // Fails when JWKS has 0 ES256 keys (e.g. RS256-only)
    provider.setJwksKeys([
      {
        kty: 'RSA',
        use: 'sig',
        alg: 'RS256',
        kid: 'rsa-1',
        n: 'abc',
        e: 'AQAB',
      },
    ])
    const noEs256Probe = await testIdentraSsoConnection(
      { issuerUrl: ISSUER_URL, clientId: CLIENT_ID },
      { fetch: provider.mockFetch },
    )
    assert.equal(noEs256Probe.ok, false)
    assert.equal(noEs256Probe.es256KeyCount, 0)
    assert.match(noEs256Probe.message, /ES256/i)

    // Rejects structurally invalid ES256/P-256 JWK and private JWK via Web Crypto importKey (#7)
    provider.setJwksKeys([
      {
        kty: 'EC',
        crv: 'P-256',
        use: 'sig',
        alg: 'ES256',
        kid: 'bad-coords-1',
        x: 'not-a-valid-p256-coordinate',
        y: 'not-a-valid-p256-coordinate',
      },
      {
        ...provider.publicJwk,
        kid: 'private-leak-1',
        d: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
    ])
    const invalidJwkProbe = await testIdentraSsoConnection(
      { issuerUrl: ISSUER_URL, clientId: CLIENT_ID },
      { fetch: provider.mockFetch },
    )
    assert.equal(invalidJwkProbe.ok, false)
    assert.equal(invalidJwkProbe.es256KeyCount, 0)
    assert.match(invalidJwkProbe.message, /ES256/i)

    // Counts only usable public ES256 keys when mixed with invalid candidates
    provider.setJwksKeys([
      {
        kty: 'EC',
        crv: 'P-256',
        use: 'sig',
        alg: 'ES256',
        kid: 'bad-coords-2',
        x: 'invalid',
        y: 'invalid',
      },
      provider.publicJwk,
    ])
    const mixedJwkProbe = await testIdentraSsoConnection(
      { issuerUrl: ISSUER_URL, clientId: CLIENT_ID },
      { fetch: provider.mockFetch },
    )
    assert.equal(mixedJwkProbe.ok, true)
    assert.equal(mixedJwkProbe.es256KeyCount, 1)
    provider.resetJwks()

    // Fails on invalid issuer / non-loopback http / discovery error
    const invalidProbe = await testIdentraSsoConnection(
      { issuerUrl: 'not-a-url' },
      { fetch: provider.mockFetch },
    )
    assert.equal(invalidProbe.ok, false)

    const httpProbe = await testIdentraSsoConnection(
      { issuerUrl: 'http://id.example.com' },
      { fetch: provider.mockFetch },
    )
    assert.equal(httpProbe.ok, false)
    assert.match(httpProbe.message, /HTTP/i)

    provider.setFailDiscoveryStatus(503)
    const downProbe = await testIdentraSsoConnection(
      { issuerUrl: ISSUER_URL },
      { fetch: provider.mockFetch },
    )
    assert.equal(downProbe.ok, false)
    provider.setFailDiscoveryStatus(null)
  } finally {
    await mf.dispose()
  }
})

/* ========================================================================== */
/* 3. Dynamic IdentraClient Cache & Service Binding                           */
/* ========================================================================== */

test('3. Dynamic IdentraClient cache invalidation, encryption secret precedence, and Service Binding isolation', async () => {
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(null)
    clearIdentraClientCacheForTest()

    // Secret precedence: identraEncryptionKey -> cfEnv override -> storageSecret -> cfEnv storageSecret
    assert.equal(
      resolveIdentraEncryptionSecret(
        { identraEncryptionKey: 'key-1', storageSecret: 'key-3' },
        { NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY: 'key-2' },
      ),
      'key-1',
    )
    assert.equal(
      resolveIdentraEncryptionSecret(
        { identraEncryptionKey: '', storageSecret: 'key-3' },
        { NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY: 'key-2' },
      ),
      'key-2',
    )
    assert.equal(
      resolveIdentraEncryptionSecret(
        { identraEncryptionKey: '', storageSecret: 'key-3' },
        { NUXT_PLATFORM_STORAGE_SECRET: 'key-4' },
      ),
      'key-3',
    )
    assert.equal(
      resolveIdentraEncryptionSecret(
        { identraEncryptionKey: '', storageSecret: '' },
        { NUXT_PLATFORM_STORAGE_SECRET: 'key-4' },
      ),
      'key-4',
    )

    const baseRuntime: identraPlatform.IdentraSsoRuntimeConfig = {
      enabled: true,
      mode: 'optional',
      issuerUrl: ISSUER_URL,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      webhookSecret: WEBHOOK_SECRET_CURRENT,
      webhookSecrets: [WEBHOOK_SECRET_CURRENT],
      buttonLabel: 'Uniiem ID',
      revision: 2,
      updatedAt: null,
      updatedBy: 1,
      isRuntimeConfigured: true,
    }

    // Reuses cached client for identical config
    setIdentraFetchForTest(provider.mockFetch)
    const c1 = await getIdentraClient(baseRuntime, {
      portalOrigin: PORTAL_ORIGIN,
    })
    const c2 = await getIdentraClient(baseRuntime, {
      portalOrigin: PORTAL_ORIGIN,
    })
    assert.equal(c1, c2)

    // Invalidates when issuer, clientId, clientSecret, webhookSecrets, or fetchGeneration changes
    const cIssuer = await getIdentraClient(
      { ...baseRuntime, issuerUrl: 'https://id2.uniiem.example' },
      { portalOrigin: PORTAL_ORIGIN },
    )
    assert.notEqual(cIssuer, c1)

    const cClientId = await getIdentraClient(
      { ...baseRuntime, clientId: 'cli_other' },
      { portalOrigin: PORTAL_ORIGIN },
    )
    assert.notEqual(cClientId, c1)

    const cClientSecret = await getIdentraClient(
      { ...baseRuntime, clientSecret: 'sec_rotated_secret' },
      { portalOrigin: PORTAL_ORIGIN },
    )
    assert.notEqual(cClientSecret, c1)

    const cWebhook = await getIdentraClient(
      {
        ...baseRuntime,
        webhookSecrets: [WEBHOOK_SECRET_CURRENT, WEBHOOK_SECRET_PREVIOUS],
      },
      { portalOrigin: PORTAL_ORIGIN },
    )
    assert.notEqual(cWebhook, c1)

    // Changing fetchGeneration invalidates cache
    setIdentraFetchForTest(provider.mockFetch)
    const cNextGen = await getIdentraClient(baseRuntime, {
      portalOrigin: PORTAL_ORIGIN,
    })
    assert.notEqual(cNextGen, c1)

    // Cloudflare Service Binding routing & per-binding WeakMap cache isolation
    setIdentraFetchForTest(null)
    let bindingACalls = 0
    let bindingBCalls = 0
    const bindingA = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        bindingACalls += 1
        return provider.mockFetch(input, init)
      },
    }
    const bindingB = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        bindingBCalls += 1
        return provider.mockFetch(input, init)
      },
    }
    const clientA1 = await getIdentraClient(baseRuntime, {
      portalOrigin: PORTAL_ORIGIN,
      cfEnv: { IDENTRA: bindingA },
    })
    const clientA2 = await getIdentraClient(baseRuntime, {
      portalOrigin: PORTAL_ORIGIN,
      cfEnv: { IDENTRA: bindingA },
    })
    const clientB1 = await getIdentraClient(baseRuntime, {
      portalOrigin: PORTAL_ORIGIN,
      cfEnv: { IDENTRA: bindingB },
    })
    assert.equal(clientA1, clientA2)
    assert.notEqual(clientA1, clientB1)

    await clientA1.discover({ forceRefresh: true })
    await clientB1.discover({ forceRefresh: true })
    assert.equal(bindingACalls, 1)
    assert.equal(bindingBCalls, 1)
  } finally {
    setIdentraFetchForTest(null)
    clearIdentraClientCacheForTest()
  }
})

/* ========================================================================== */
/* 4. OIDC Login, Callback, Assurance & Provisioning                          */
/* ========================================================================== */

test('4. OIDC login, callback, PKCE/RFC 9207/assurance, UserInfo fallback, new-user provisioning, existing-link login & no email auto-merge', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)

    // 4a. Disabled mode in /config and /status
    const disabledCfg = await (
      await h.request('/api/auth/identra/config')
    ).json()
    assert.deepEqual(disabledCfg, {
      enabled: false,
      mode: 'optional',
      buttonLabel: 'Uniiem ID',
    })
    const disabledStatus = await (await h.request('/api/auth/status')).json()
    assert.deepEqual(disabledStatus.identraSso, {
      enabled: false,
      mode: 'optional',
      buttonLabel: 'Uniiem ID',
    })

    // 4b. Optional & Primary mode in /config and /status
    await h.enableIdentraSso({ mode: 'optional', buttonLabel: 'Uniiem ID Pro' })
    assert.deepEqual(
      await (await h.request('/api/auth/identra/config')).json(),
      { enabled: true, mode: 'optional', buttonLabel: 'Uniiem ID Pro' },
    )
    assert.deepEqual(
      (await (await h.request('/api/auth/status')).json()).identraSso,
      { enabled: true, mode: 'optional', buttonLabel: 'Uniiem ID Pro' },
    )

    await h.enableIdentraSso({ mode: 'primary', buttonLabel: 'Uniiem ID' })
    assert.deepEqual(
      (await (await h.request('/api/auth/status')).json()).identraSso,
      { enabled: true, mode: 'primary', buttonLabel: 'Uniiem ID' },
    )

    // 4c. GET /login: PKCE S256 persisted + open-redirect & auth-loop sanitization
    for (const badReturnTo of [
      '//evil.com/phish',
      'https://evil.com/steal',
      '/signin?next=/workspace',
      '/auth/identra/complete?token=ob_123',
      '/signup',
      '/api/auth/status',
    ]) {
      const loginRes = await h.request(
        `/api/auth/identra/login?returnTo=${encodeURIComponent(badReturnTo)}`,
      )
      assert.equal(loginRes.status, 302)
      const loc = loginRes.headers.get('location')!
      const state = new URL(loc).searchParams.get('state')!
      const txRow = await h.db
        .prepare(
          'SELECT return_to, purpose, code_verifier FROM identra_auth_tx WHERE state=?',
        )
        .bind(state)
        .first<{ return_to: string; purpose: string; code_verifier: string }>()
      assert.ok(txRow)
      assert.equal(txRow.return_to, '/workspace', `failed for ${badReturnTo}`)
      assert.equal(txRow.purpose, 'login')
      assert.equal(
        createHash('sha256').update(txRow.code_verifier).digest('base64url'),
        new URL(loc).searchParams.get('code_challenge'),
      )
    }

    // 4d. Brand-new user auto-provisioning via UserInfo fallback (email/name omitted from ID Token)
    const newUserJar = new CookieJar()
    const startNewRes = await h.request(
      `/api/auth/identra/login?returnTo=${encodeURIComponent('/account/plan?plan=pro#billing')}`,
      { jar: newUserJar },
    )
    assert.equal(startNewRes.status, 302)
    const txBindingSetCookie = startNewRes.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${identraUtils.IDENTRA_TX_BINDING_COOKIE}=`))
    assert.ok(
      txBindingSetCookie,
      '__Host-chronoframe-identra-tx cookie must be minted on login initiation',
    )
    assert.match(txBindingSetCookie, /HttpOnly/i)
    assert.match(txBindingSetCookie, /Secure/i)
    assert.match(txBindingSetCookie, /SameSite=Lax/i)
    assert.match(txBindingSetCookie, /Path=\//i)
    assert.doesNotMatch(txBindingSetCookie, /Domain=/i)
    const capturedBindingCookie = newUserJar.get(
      identraUtils.IDENTRA_TX_BINDING_COOKIE,
    )
    assert.ok(capturedBindingCookie)

    const newAuthUrl = startNewRes.headers.get('location')!
    const newCallbackUrl = provider.authorize(newAuthUrl, {
      sub: 'usr_new_photographer_01',
      email: 'NewPhoto@Example.com',
      emailVerified: true,
      name: 'Ada Photographer',
      picture: `${ISSUER_URL}/api/v1/avatars/usr_new_photographer_01`,
      sid: 'ses_new_01',
      securityVersion: 3,
      omitEmailFromIdToken: true,
      omitNameFromIdToken: true,
    })

    const cbRes = await h.request(newCallbackUrl, { jar: newUserJar })
    assert.equal(cbRes.status, 302)
    assert.equal(
      cbRes.headers.get('location'),
      '/account/plan?plan=pro#billing',
    )
    assert.equal(
      newUserJar.get(identraUtils.IDENTRA_TX_BINDING_COOKIE),
      undefined,
      'Binding cookie must be cleared after callback consumes transaction',
    )
    assert.ok(provider.stats().userInfoCalls >= 1, 'UserInfo fallback must run')

    // Replay without binding cookie is rejected before consuming tx -> invalid_request
    const replayNoCookieRes = await h.request(newCallbackUrl)
    assert.equal(replayNoCookieRes.status, 302)
    assert.equal(
      replayNoCookieRes.headers.get('location'),
      '/signin?identra_error=invalid_request',
    )

    // Atomic single-use tx: replaying callback URL WITH captured binding cookie -> transaction_expired
    const replayJar = new CookieJar()
    replayJar.set(identraUtils.IDENTRA_TX_BINDING_COOKIE, capturedBindingCookie)
    const replayRes = await h.request(newCallbackUrl, { jar: replayJar })
    assert.equal(replayRes.status, 302)
    assert.equal(
      replayRes.headers.get('location'),
      '/signin?identra_error=transaction_expired',
    )

    // Verify provisioned user, onboarding trigger, signup_offer, ZERO admin roles, default workspace, and cookie!
    const newUserRow = await h.db
      .prepare(
        "SELECT id, email_verified, name, signup_offer FROM platform_users WHERE email='newphoto@example.com'",
      )
      .first<{
        id: number
        email_verified: number
        name: string
        signup_offer: string | null
      }>()
    assert.ok(newUserRow)
    assert.ok(Number.isSafeInteger(newUserRow.id) && newUserRow.id > 0)
    assert.equal(newUserRow.email_verified, 1)
    assert.equal(newUserRow.name, 'Ada Photographer')
    assert.ok(newUserRow.signup_offer, 'signup_offer must be populated')

    const onboardingRow = await h.db
      .prepare('SELECT * FROM platform_account_onboarding WHERE user_id=?')
      .bind(newUserRow.id)
      .first()
    assert.ok(
      onboardingRow,
      'platform_account_onboarding trigger row must exist',
    )

    const adminRoleRow = await h.db
      .prepare('SELECT * FROM platform_admin_roles WHERE user_id=?')
      .bind(newUserRow.id)
      .first()
    assert.equal(adminRoleRow, null, 'SSO signup must NEVER grant admin roles')

    const workspaceRow = await h.db
      .prepare('SELECT * FROM platform_workspaces WHERE owner_user_id=?')
      .bind(newUserRow.id)
      .first()
    assert.ok(workspaceRow, 'default workspace must be auto-provisioned')

    // Check __Host-chronoframe-auth cookie flags & acceptance by Better Auth api.getSession()
    const setCookie = cbRes.headers
      .getSetCookie()
      .find((c) => c.startsWith('__Host-chronoframe-auth='))
    assert.ok(setCookie, '__Host-chronoframe-auth cookie must be minted')
    assert.match(setCookie, /HttpOnly/i)
    assert.match(setCookie, /Secure/i)
    assert.match(setCookie, /SameSite=Lax/i)
    assert.doesNotMatch(setCookie, /Domain=/i)

    const authSession = await h.createAuth().api.getSession({
      headers: new Headers({ cookie: newUserJar.header() }),
    })
    assert.ok(authSession)
    assert.equal(Number(authSession.user.id), newUserRow.id)
    assert.equal(authSession.user.email, 'newphoto@example.com')

    // Verify encrypted id_token_hint stored in identra_session_meta
    const sessionMeta = await h.db
      .prepare(
        'SELECT identra_sid, id_token_hint_enc FROM identra_session_meta WHERE session_id=?',
      )
      .bind(Number(authSession.session.id))
      .first<{ identra_sid: string | null; id_token_hint_enc: string }>()
    assert.ok(sessionMeta)
    assert.equal(sessionMeta.identra_sid, 'ses_new_01')
    assert.match(sessionMeta.id_token_hint_enc, /^v1:/)

    // 4e. RFC 9207 iss mismatch rejected
    const badIssJar = new CookieJar()
    const badIssStart = await h.request('/api/auth/identra/login', {
      jar: badIssJar,
    })
    const badIssCb = provider.authorize(
      badIssStart.headers.get('location')!,
      {
        sub: 'usr_bad_iss',
        email: 'badiss@example.com',
        emailVerified: true,
      },
      { issOverride: 'https://rogue.issuer.example' },
    )
    const badIssRes = await h.request(badIssCb, { jar: badIssJar })
    assert.equal(badIssRes.status, 302)
    assert.equal(
      badIssRes.headers.get('location'),
      '/signin?identra_error=callback_failed',
    )

    // 4f. IdentraAssuranceError('EMAIL_NOT_VERIFIED') -> email_not_verified
    const unverifiedJar = new CookieJar()
    const unverifiedStart = await h.request('/api/auth/identra/login', {
      jar: unverifiedJar,
    })
    const unverifiedCb = provider.authorize(
      unverifiedStart.headers.get('location')!,
      {
        sub: 'usr_unverified_01',
        email: 'unverified@example.com',
        emailVerified: false,
      },
    )
    const unverifiedRes = await h.request(unverifiedCb, { jar: unverifiedJar })
    assert.equal(unverifiedRes.status, 302)
    assert.equal(
      unverifiedRes.headers.get('location'),
      '/signin?identra_error=email_not_verified',
    )

    // 4g. Existing linked user login: updates external profile, monotonic securityVersion, skips local 2FA
    // Enable local TOTP on the existing linked user to confirm SSO login bypasses local 2FA!
    await h.db
      .prepare('UPDATE platform_users SET two_factor_enabled=1 WHERE id=?')
      .bind(newUserRow.id)
      .run()
    await h.db
      .prepare(
        "INSERT INTO platform_two_factors(user_id,secret,backup_codes,verified) VALUES(?,'dummy-secret','[]',1)",
      )
      .bind(newUserRow.id)
      .run()

    const reloginJar = new CookieJar()
    const reloginStart = await h.request('/api/auth/identra/login', {
      jar: reloginJar,
    })
    const reloginCb = provider.authorize(
      reloginStart.headers.get('location')!,
      {
        sub: 'usr_new_photographer_01',
        email: 'updated-ext@example.com',
        emailVerified: true,
        name: 'Ada Updated',
        sid: 'ses_new_02',
        securityVersion: 2, // lower than current 3 -> must NOT regress!
      },
    )
    const reloginRes = await h.request(reloginCb, { jar: reloginJar })
    assert.equal(reloginRes.status, 302)
    assert.equal(reloginRes.headers.get('location'), '/workspace')
    const reloginSession = await h.createAuth().api.getSession({
      headers: new Headers({ cookie: reloginJar.header() }),
    })
    assert.equal(Number(reloginSession?.user.id), newUserRow.id)

    const updatedLink = await h.db
      .prepare(
        'SELECT external_name, external_email, last_security_version FROM identra_identity_links WHERE subject=?',
      )
      .bind('usr_new_photographer_01')
      .first<{
        external_name: string | null
        external_email: string | null
        last_security_version: number
      }>()
    assert.ok(updatedLink)
    assert.equal(updatedLink.external_name, 'Ada Updated')
    assert.equal(updatedLink.external_email, 'updated-ext@example.com')
    assert.equal(
      updatedLink.last_security_version,
      3,
      'last_security_version must stay monotonic',
    )

    // Blocks frozen & revoked links, plus local suspended & deleted accounts
    const loginAttemptForExisting = async () => {
      const attemptJar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar: attemptJar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub: 'usr_new_photographer_01',
        email: 'updated-ext@example.com',
        emailVerified: true,
      })
      return h.request(cb, { jar: attemptJar })
    }

    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='frozen' WHERE subject=?",
      )
      .bind('usr_new_photographer_01')
      .run()
    assert.equal(
      (await loginAttemptForExisting()).headers.get('location'),
      '/signin?identra_error=account_frozen',
    )

    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='revoked' WHERE subject=?",
      )
      .bind('usr_new_photographer_01')
      .run()
    assert.equal(
      (await loginAttemptForExisting()).headers.get('location'),
      '/signin?identra_error=account_revoked',
    )

    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='active' WHERE subject=?",
      )
      .bind('usr_new_photographer_01')
      .run()
    await h.db
      .prepare(
        "INSERT INTO platform_account_controls(user_id,suspended,public_reason) VALUES(?,1,'Review')",
      )
      .bind(newUserRow.id)
      .run()
    assert.equal(
      (await loginAttemptForExisting()).headers.get('location'),
      '/signin?identra_error=account_suspended',
    )
    await h.db
      .prepare('DELETE FROM platform_account_controls WHERE user_id=?')
      .bind(newUserRow.id)
      .run()

    const now = Date.now()
    await h.db
      .prepare(
        "INSERT INTO platform_account_deletions(user_id,generation,state,source,reason,marked_at,purge_at,previous_suspended,previous_reason,next_attempt_at) VALUES(?,'gen-1','marked','admin','Test',?,?,0,'',?)",
      )
      .bind(newUserRow.id, now, now + 86_400_000, now + 86_400_000)
      .run()
    assert.equal(
      (await loginAttemptForExisting()).headers.get('location'),
      '/signin?identra_error=account_deleted',
    )
    await h.db
      .prepare('DELETE FROM platform_account_deletions WHERE user_id=?')
      .bind(newUserRow.id)
      .run()

    // 4h. NEVER auto-merge on email collision -> creates single-use claim onboarding
    const localUser = await h.createVerifiedLocalUser({
      email: 'collision@example.com',
      password: 'CollisionPassword!2026',
    })
    const collideJar = new CookieJar()
    const collideStart = await h.request('/api/auth/identra/login', {
      jar: collideJar,
    })
    const collideCb = provider.authorize(
      collideStart.headers.get('location')!,
      {
        sub: 'usr_collision_sub_01',
        email: 'collision@example.com',
        emailVerified: true,
        name: 'External Collision',
      },
    )
    const collideRes = await h.request(collideCb, { jar: collideJar })
    assert.equal(collideRes.status, 302)
    const completeLoc = collideRes.headers.get('location')!
    assert.match(completeLoc, /^\/auth\/identra\/complete\?token=ob_/)
    assert.equal(
      collideJar.get('__Host-chronoframe-auth'),
      undefined,
      'Email collision must NEVER mint a session before verification',
    )
    const claimLink = await h.db
      .prepare('SELECT * FROM identra_identity_links WHERE subject=?')
      .bind('usr_collision_sub_01')
      .first()
    assert.equal(claimLink, null, 'Email collision must NEVER auto-link')

    const onboardingToken = new URL(
      completeLoc,
      PORTAL_ORIGIN,
    ).searchParams.get('token')!
    const pendingRow = await h.db
      .prepare(
        'SELECT mode, conflict_user_id FROM identra_pending_onboarding WHERE token=?',
      )
      .bind(onboardingToken)
      .first<{ mode: string; conflict_user_id: number | null }>()
    assert.ok(pendingRow)
    assert.equal(pendingRow.mode, 'claim')
    assert.equal(pendingRow.conflict_user_id, localUser.userId)

    // Colliding local user checks: suspended, deleted, already-bound-other-sub
    const attemptCollision = async (email: string, sub: string) => {
      const attemptJar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar: attemptJar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
      })
      return h.request(cb, { jar: attemptJar })
    }

    await h.db
      .prepare(
        "INSERT INTO platform_account_controls(user_id,suspended,public_reason) VALUES(?,1,'Suspended')",
      )
      .bind(localUser.userId)
      .run()
    assert.equal(
      (
        await attemptCollision('collision@example.com', 'usr_collision_sub_02')
      ).headers.get('location'),
      '/signin?identra_error=account_suspended',
    )
    await h.db
      .prepare('DELETE FROM platform_account_controls WHERE user_id=?')
      .bind(localUser.userId)
      .run()

    await h.db
      .prepare(
        "INSERT INTO platform_account_deletions(user_id,generation,state,source,reason,marked_at,purge_at,previous_suspended,previous_reason,next_attempt_at) VALUES(?,'gen-2','marked','admin','Test',?,?,0,'',?)",
      )
      .bind(localUser.userId, now, now + 86_400_000, now + 86_400_000)
      .run()
    assert.equal(
      (
        await attemptCollision('collision@example.com', 'usr_collision_sub_03')
      ).headers.get('location'),
      '/signin?identra_error=account_deleted',
    )
    await h.db
      .prepare('DELETE FROM platform_account_deletions WHERE user_id=?')
      .bind(localUser.userId)
      .run()

    // Local user already bound to another sub (newUserRow has email newphoto@example.com & sub usr_new_photographer_01)
    assert.equal(
      (
        await attemptCollision('newphoto@example.com', 'usr_different_sub_99')
      ).headers.get('location'),
      '/signin?identra_error=email_already_bound',
    )
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 5. Account Claim Onboarding                                                */
/* ========================================================================== */

test('5. Account claim onboarding: password, password+TOTP/backup, password+email 2FA, and passwordless+TOTP factor separation', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    const triggerClaim = async (email: string, sub: string) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        name: 'Claiming User',
        sid: `ses_claim_${sub}`,
      })
      const res = await h.request(cb, { jar })
      assert.equal(res.status, 302)
      const loc = res.headers.get('location')!
      assert.match(loc, /^\/auth\/identra\/complete\?token=ob_/)
      return new URL(loc, PORTAL_ORIGIN).searchParams.get('token')!
    }

    // 5a. Password-only claim
    const pwdPassword = 'ClaimPasswordOnly!2026'
    const pwdUser = await h.createVerifiedLocalUser({
      email: 'claim-pwd@example.com',
      password: pwdPassword,
    })
    const pwdToken = await triggerClaim(
      'claim-pwd@example.com',
      'usr_claim_pwd',
    )

    const pwdInfo = await (
      await h.request(`/api/auth/identra/onboarding/${pwdToken}`)
    ).json()
    assert.equal(pwdInfo.mode, 'claim')
    assert.equal(pwdInfo.hasPassword, true)
    assert.equal(pwdInfo.twoFactorEnabled, false)
    assert.equal(pwdInfo.emailTwoFactorEnabled, false)

    // Wrong password rejected (token stays valid)
    const wrongPwdRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: pwdToken, password: 'WrongPassword!2026' },
      },
    )
    assert.equal(wrongPwdRes.status, 400)
    assert.equal((await wrongPwdRes.json()).code, 'invalid_credentials')

    // Valid password succeeds + mints session
    const claimJar = new CookieJar()
    const okPwdRes = await h.request('/api/auth/identra/complete-onboarding', {
      method: 'POST',
      body: { token: pwdToken, password: pwdPassword },
      jar: claimJar,
    })
    assert.equal(okPwdRes.status, 200)
    assert.equal((await okPwdRes.json()).ok, true)
    const claimedSession = await h.createAuth().api.getSession({
      headers: new Headers({ cookie: claimJar.header() }),
    })
    assert.equal(Number(claimedSession?.user.id), pwdUser.userId)

    // Token is single-use -> 410 onboarding_expired
    const replayPwdRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: pwdToken, password: pwdPassword },
      },
    )
    assert.equal(replayPwdRes.status, 410)
    assert.equal((await replayPwdRes.json()).code, 'onboarding_expired')

    // 5b. Password + TOTP 2FA claim (missing -> two_factor_required, wrong -> invalid_two_factor_code, valid TOTP succeeds)
    const totpPassword = 'ClaimTotpPassword!2026'
    const totpUser = await h.createVerifiedLocalUser({
      email: 'claim-totp@example.com',
      password: totpPassword,
      totp: true,
    })
    const totpToken = await triggerClaim(
      'claim-totp@example.com',
      'usr_claim_totp',
    )

    const missingTotpRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: totpToken, password: totpPassword },
      },
    )
    assert.equal(missingTotpRes.status, 400)
    assert.equal((await missingTotpRes.json()).code, 'two_factor_required')

    const wrongTotpRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: totpToken,
          password: totpPassword,
          secondFactorMethod: 'totp',
          secondFactorCode: '000000',
        },
      },
    )
    assert.equal(wrongTotpRes.status, 400)
    assert.equal((await wrongTotpRes.json()).code, 'invalid_two_factor_code')

    const validTotpRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: totpToken,
          password: totpPassword,
          secondFactorMethod: 'totp',
          secondFactorCode: generateTotpFromUri(totpUser.totpUri!),
        },
      },
    )
    assert.equal(validTotpRes.status, 200)
    assert.equal((await validTotpRes.json()).ok, true)

    // 5c. Backup code claim: single-use backup code succeeds once and cannot be reused
    const backupPassword = 'ClaimBackupPassword!2026'
    const backupUser = await h.createVerifiedLocalUser({
      email: 'claim-backup@example.com',
      password: backupPassword,
      totp: true,
    })
    const backupToken1 = await triggerClaim(
      'claim-backup@example.com',
      'usr_claim_backup_1',
    )
    const firstBackupCode = backupUser.backupCodes[0]!
    const secondBackupCode = backupUser.backupCodes[1]!
    const okBackupRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: backupToken1,
          password: backupPassword,
          secondFactorMethod: 'backup',
          secondFactorCode: firstBackupCode,
        },
      },
    )
    assert.equal(okBackupRes.status, 200)

    // Remove the link so we can trigger a second claim on the same account to prove backup code reuse is rejected
    await h.db
      .prepare('DELETE FROM identra_identity_links WHERE user_id=?')
      .bind(backupUser.userId)
      .run()
    const backupToken2 = await triggerClaim(
      'claim-backup@example.com',
      'usr_claim_backup_2',
    )
    const reuseBackupRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: backupToken2,
          password: backupPassword,
          secondFactorMethod: 'backup',
          secondFactorCode: firstBackupCode,
        },
      },
    )
    assert.equal(reuseBackupRes.status, 400)
    assert.equal((await reuseBackupRes.json()).code, 'invalid_two_factor_code')
    const okSecondBackupRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: backupToken2,
          password: backupPassword,
          secondFactorMethod: 'backup',
          secondFactorCode: secondBackupCode,
        },
      },
    )
    assert.equal(okSecondBackupRes.status, 200)

    // 5d. Password + Email 2FA claim
    const email2faPwd = 'ClaimEmail2faPassword!2026'
    await h.createVerifiedLocalUser({
      email: 'claim-email2fa@example.com',
      password: email2faPwd,
      emailTwoFactor: true,
    })
    const email2faToken = await triggerClaim(
      'claim-email2fa@example.com',
      'usr_claim_email2fa',
    )
    // Password account cannot request claim_email
    const badPurposeRes = await h.request(
      '/api/auth/identra/onboarding/send-code',
      {
        method: 'POST',
        body: { token: email2faToken, purpose: 'claim_email' },
      },
    )
    assert.equal(badPurposeRes.status, 400)

    const send2faRes = await h.request(
      '/api/auth/identra/onboarding/send-code',
      {
        method: 'POST',
        body: { token: email2faToken, purpose: 'email_2fa' },
      },
    )
    assert.equal(send2faRes.status, 200)
    const email2faCode = h.sentMails.at(-1)!.text.match(/\b[0-9]{6}\b/)![0]
    const okEmail2faRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: email2faToken,
          password: email2faPwd,
          secondFactorMethod: 'email',
          secondFactorCode: email2faCode,
        },
      },
    )
    assert.equal(okEmail2faRes.status, 200)
    assert.equal((await okEmail2faRes.json()).ok, true)

    // 5e. Passwordless (!hasPassword) claim + TOTP factor separation
    const passwordlessUser = await h.createVerifiedLocalUser({
      email: 'claim-passwordless-totp@example.com',
      totp: true,
      emailTwoFactor: true,
    })
    const pwlessToken = await triggerClaim(
      'claim-passwordless-totp@example.com',
      'usr_claim_pwless_totp',
    )
    const pwlessInfo = await (
      await h.request(`/api/auth/identra/onboarding/${pwlessToken}`)
    ).json()
    assert.equal(pwlessInfo.hasPassword, false)
    assert.equal(pwlessInfo.twoFactorEnabled, true)
    assert.equal(pwlessInfo.preferredTwoFactorMethod, 'totp')

    // Missing emailCode -> email_code_required
    const missingCodeRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: pwlessToken },
      },
    )
    assert.equal(missingCodeRes.status, 400)
    assert.equal((await missingCodeRes.json()).code, 'email_code_required')

    // Passwordless account CANNOT send email_2fa (email cannot be used twice)
    const blockedEmail2fa = await h.request(
      '/api/auth/identra/onboarding/send-code',
      {
        method: 'POST',
        body: { token: pwlessToken, purpose: 'email_2fa' },
      },
    )
    assert.equal(blockedEmail2fa.status, 400)

    // Send primary claim_email code
    const sendClaimCode = await h.request(
      '/api/auth/identra/onboarding/send-code',
      {
        method: 'POST',
        body: { token: pwlessToken, purpose: 'claim_email' },
      },
    )
    assert.equal(sendClaimCode.status, 200)
    const claimEmailCode = h.sentMails.at(-1)!.text.match(/\b[0-9]{6}\b/)![0]

    // Trying to satisfy TOTP/2FA with the SAME email code must FAIL
    const reuseAsEmail2fa = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: pwlessToken,
          emailCode: claimEmailCode,
          secondFactorMethod: 'email',
          secondFactorCode: claimEmailCode,
        },
      },
    )
    assert.equal(reuseAsEmail2fa.status, 400)
    assert.equal((await reuseAsEmail2fa.json()).code, 'invalid_two_factor_code')

    // Omitting secondFactorCode still demands 2FA
    const missing2faPwless = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: pwlessToken, emailCode: claimEmailCode },
      },
    )
    assert.equal(missing2faPwless.status, 400)
    assert.equal((await missing2faPwless.json()).code, 'two_factor_required')

    // Providing BOTH claim_email code AND valid TOTP succeeds!
    const okPwlessTotp = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: pwlessToken,
          emailCode: claimEmailCode,
          secondFactorMethod: 'totp',
          secondFactorCode: generateTotpFromUri(passwordlessUser.totpUri!),
        },
      },
    )
    assert.equal(okPwlessTotp.status, 200)
    assert.equal((await okPwlessTotp.json()).ok, true)
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 6. Authenticated Link, Unlink & Lockout Guard                              */
/* ========================================================================== */

test('6. Authenticated link, status, error guards, unlink freshness/password, and bidirectional lockout guard', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    const pwdA = 'UserALinkPassword!2026'
    const userA = await h.createVerifiedLocalUser({
      email: 'link-a@example.com',
      password: pwdA,
    })
    const userB = await h.createVerifiedLocalUser({
      email: 'link-b@example.com',
      password: 'UserBLinkPassword!2026',
    })

    // 6a. GET /link -> callback purpose='link' -> GET /link/status (with usr_ fallback avatar + accountPortalUrl)
    const linkStartA = await h.request('/api/auth/identra/link', {
      jar: userA.jar,
    })
    assert.equal(linkStartA.status, 302)
    const linkCbA = provider.authorize(linkStartA.headers.get('location')!, {
      sub: 'usr_linked_alpha_01',
      email: 'alpha@uniiem.example',
      emailVerified: true,
      name: 'Alpha User',
      omitPictureFromIdToken: true,
    })
    const linkCbResA = await h.request(linkCbA, { jar: userA.jar })
    assert.equal(linkCbResA.status, 302)
    assert.equal(
      linkCbResA.headers.get('location'),
      '/account?identra=linked#security',
    )

    const statusA = await (
      await h.request('/api/auth/identra/link/status', { jar: userA.jar })
    ).json()
    assert.equal(statusA.linked, true)
    assert.equal(statusA.status, 'active')
    assert.equal(statusA.subject, 'usr_linked_alpha_01')
    assert.equal(
      statusA.externalAvatarUrl,
      `${ISSUER_URL}/api/v1/avatars/usr_linked_alpha_01`,
    )
    assert.equal(statusA.accountPortalUrl, `${ISSUER_URL}/account`)
    assert.equal(statusA.canUnlink, true)
    assert.equal(statusA.unlinkBlockedReason, null)

    // 6b. already_linked when user A tries to start linking again
    const relinkA = await h.request('/api/auth/identra/link', {
      jar: userA.jar,
    })
    assert.equal(relinkA.status, 302)
    assert.equal(
      relinkA.headers.get('location'),
      '/account?identra_error=already_linked#security',
    )

    // 6c. Cross-browser callback without User B's tx binding cookie -> invalid_request (without consuming tx);
    //     same-browser session switch (User B's tx binding cookie + User A's session) -> session_mismatch.
    const linkStartB1 = await h.request('/api/auth/identra/link', {
      jar: userB.jar,
    })
    const linkB1State = new URL(
      linkStartB1.headers.get('location')!,
    ).searchParams.get('state')!
    const mismatchCb = provider.authorize(
      linkStartB1.headers.get('location')!,
      {
        sub: 'usr_mismatch_01',
        email: 'mismatch@uniiem.example',
        emailVerified: true,
      },
    )
    const crossBrowserRes = await h.request(mismatchCb, { jar: userA.jar })
    assert.equal(crossBrowserRes.status, 302)
    assert.equal(
      crossBrowserRes.headers.get('location'),
      '/signin?identra_error=invalid_request',
    )
    const unconsumedLinkTx = await h.db
      .prepare('SELECT consumed_at FROM identra_auth_tx WHERE state=?')
      .bind(linkB1State)
      .first<{ consumed_at: string | null }>()
    assert.equal(
      unconsumedLinkTx?.consumed_at,
      null,
      'Cross-browser link CSRF rejection must not consume the initiating transaction',
    )

    const switchedBrowserJar = userA.jar.clone()
    switchedBrowserJar.set(
      identraUtils.IDENTRA_TX_BINDING_COOKIE,
      userB.jar.get(identraUtils.IDENTRA_TX_BINDING_COOKIE)!,
    )
    const mismatchRes = await h.request(mismatchCb, { jar: switchedBrowserJar })
    assert.equal(mismatchRes.status, 302)
    assert.equal(
      mismatchRes.headers.get('location'),
      '/account?identra_error=session_mismatch#security',
    )

    // 6d. already_bound_other when User B tries to link User A's sub
    const linkStartB2 = await h.request('/api/auth/identra/link', {
      jar: userB.jar,
    })
    const stolenSubCb = provider.authorize(
      linkStartB2.headers.get('location')!,
      {
        sub: 'usr_linked_alpha_01',
        email: 'alpha@uniiem.example',
        emailVerified: true,
      },
    )
    const stolenRes = await h.request(stolenSubCb, { jar: userB.jar })
    assert.equal(stolenRes.status, 302)
    assert.equal(
      stolenRes.headers.get('location'),
      '/account?identra_error=already_bound_other#security',
    )

    // 6e. Freshness & currentPassword check on DELETE /link
    await h.db
      .prepare('UPDATE platform_auth_sessions SET created_at=? WHERE user_id=?')
      .bind(Date.now() - 15 * 60_000, userA.userId)
      .run()
    const staleUnlink = await h.request('/api/auth/identra/link', {
      method: 'DELETE',
      jar: userA.jar,
    })
    assert.equal(staleUnlink.status, 401)
    assert.equal((await staleUnlink.json()).code, 'SESSION_IS_NOT_FRESH')

    const wrongPwdUnlink = await h.request('/api/auth/identra/link', {
      method: 'DELETE',
      body: { currentPassword: 'WrongPassword!2026' },
      jar: userA.jar,
    })
    assert.equal(wrongPwdUnlink.status, 400)
    assert.equal((await wrongPwdUnlink.json()).code, 'invalid_credentials')

    const validPwdUnlink = await h.request('/api/auth/identra/link', {
      method: 'DELETE',
      body: { currentPassword: pwdA },
      jar: userA.jar,
    })
    assert.equal(validPwdUnlink.status, 200)
    assert.equal((await validPwdUnlink.json()).ok, true)

    // 6f. Bidirectional lockout guard: Identra-only user blocked from unlinking,
    //     unblocked by passkey OR configured social provider, and GitHub unlink allowed when Identra is linked!
    const lockoutJar = new CookieJar()
    const ssoStart = await h.request('/api/auth/identra/login', {
      jar: lockoutJar,
    })
    const ssoCb = provider.authorize(ssoStart.headers.get('location')!, {
      sub: 'usr_lockout_guard_01',
      email: 'lockout@example.com',
      emailVerified: true,
    })
    assert.equal((await h.request(ssoCb, { jar: lockoutJar })).status, 302)
    const lockoutUser = (await h.db
      .prepare(
        "SELECT id FROM platform_users WHERE email='lockout@example.com'",
      )
      .first()) as { id: number }

    // Sole login method -> canUnlink=false, DELETE /link -> 400 last_login_method
    const soleStatus = await (
      await h.request('/api/auth/identra/link/status', { jar: lockoutJar })
    ).json()
    assert.equal(soleStatus.canUnlink, false)
    assert.equal(soleStatus.unlinkBlockedReason, 'last_login_method')

    const blockedUnlink = await h.request('/api/auth/identra/link', {
      method: 'DELETE',
      jar: lockoutJar,
    })
    assert.equal(blockedUnlink.status, 400)
    assert.equal((await blockedUnlink.json()).code, 'last_login_method')

    // Enable GitHub social login & link a GitHub account to lockoutUser
    const rootActor = await h.seedRootAdmin()
    await saveSocialLoginProvider(h.db, h.storageSecret, rootActor, {
      provider: 'github',
      revision: 0,
      operation: 'save',
      clientId: 'gh-client-id',
      clientSecret: 'gh-client-secret',
      reason: 'Enable GitHub for lockout test',
    })
    const ghAccount = (await h.db
      .prepare(
        "INSERT INTO platform_accounts(account_id,provider_id,user_id,provider_username,created_at,updated_at) VALUES('gh_1001','github',?,'ghuser',1,1) RETURNING id",
      )
      .bind(lockoutUser.id)
      .first()) as { id: number }

    // Reverse direction: GitHub CAN be unlinked because Identra is actively linked!
    // Also verify passing a distinct identraEncryptionKey (separate from storageSecret) works cleanly.
    const separateIdentraKey = `idenc_${randomBytes(24).toString('hex')}`
    const currentCfgForKey = await identraSsoAdminConfig(
      h.db,
      h.storageSecret,
      PORTAL_ORIGIN,
    )
    await saveIdentraSsoConfig(
      h.db,
      separateIdentraKey,
      rootActor,
      {
        enabled: true,
        mode: 'optional',
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        webhookSecret: `${WEBHOOK_SECRET_CURRENT}\n${WEBHOOK_SECRET_PREVIOUS}`,
        buttonLabel: 'Uniiem ID',
        revision: currentCfgForKey.revision,
        reason: 'Re-encrypt Identra config with dedicated key',
      },
      PORTAL_ORIGIN,
    )
    const connectionsWrongKey = await accountConnections(
      h.db,
      h.storageSecret,
      lockoutUser.id,
    )
    assert.equal(
      connectionsWrongKey.accounts[0]!.canUnlink,
      false,
      'Without matching identraSecret, Identra fails closed',
    )
    const connectionsBefore = await accountConnections(
      h.db,
      h.storageSecret,
      lockoutUser.id,
      separateIdentraKey,
    )
    assert.equal(connectionsBefore.accounts.length, 1)
    assert.equal(connectionsBefore.accounts[0]!.canUnlink, true)
    assert.equal(
      await unlinkLoginAccount(
        h.db,
        h.storageSecret,
        lockoutUser.id,
        String(ghAccount.id),
        separateIdentraKey,
      ),
      true,
    )
    // Restore default storageSecret encryption for subsequent HTTP calls in this test
    await saveIdentraSsoConfig(
      h.db,
      h.storageSecret,
      rootActor,
      {
        enabled: true,
        mode: 'optional',
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        webhookSecret: `${WEBHOOK_SECRET_CURRENT}\n${WEBHOOK_SECRET_PREVIOUS}`,
        buttonLabel: 'Uniiem ID',
        revision: currentCfgForKey.revision + 1,
        reason: 'Restore storageSecret encryption',
      },
      PORTAL_ORIGIN,
    )

    // Now Identra is again the last method -> DELETE /link blocked
    assert.equal(
      (
        await h.request('/api/auth/identra/link', {
          method: 'DELETE',
          jar: lockoutJar,
        })
      ).status,
      400,
    )

    // Adding a passkey unlocks Identra unlink (with fresh session)
    await h.db
      .prepare(
        "INSERT INTO platform_passkeys(name,public_key,user_id,credential_id,counter,device_type,backed_up,created_at) VALUES('Key','pubkey',?,'cred_1',0,'singleDevice',0,1)",
      )
      .bind(lockoutUser.id)
      .run()
    const withPasskeyUnlink = await h.request('/api/auth/identra/link', {
      method: 'DELETE',
      jar: lockoutJar,
    })
    assert.equal(withPasskeyUnlink.status, 200)
    assert.equal((await withPasskeyUnlink.json()).ok, true)

    // Also verify unlink succeeds when linked enabled GitHub social provider is the alternative
    await h.db
      .prepare('DELETE FROM platform_passkeys WHERE user_id=?')
      .bind(lockoutUser.id)
      .run()
    await h.db
      .prepare(
        "INSERT INTO platform_accounts(account_id,provider_id,user_id,created_at,updated_at) VALUES('gh_1002','github',?,1,1)",
      )
      .bind(lockoutUser.id)
      .run()
    const relinkStart = await h.request('/api/auth/identra/link', {
      jar: lockoutJar,
    })
    const relinkCb = provider.authorize(relinkStart.headers.get('location')!, {
      sub: 'usr_lockout_guard_01',
      email: 'lockout@example.com',
      emailVerified: true,
    })
    assert.equal((await h.request(relinkCb, { jar: lockoutJar })).status, 302)
    const withSocialUnlink = await h.request('/api/auth/identra/link', {
      method: 'DELETE',
      jar: lockoutJar,
    })
    assert.equal(withSocialUnlink.status, 200)
    assert.equal((await withSocialUnlink.json()).ok, true)
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 7. Avatar Sync (SSRF, Redirect, Size, Magic Bytes, Valid PNG/JPEG)         */
/* ========================================================================== */

test('7. Avatar sync rejects SSRF/non-HTTPS/redirect/oversized/bad-magic-bytes and persists valid PNG and JPEG', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    const jar = new CookieJar()
    const s = await h.request('/api/auth/identra/login', { jar })
    const cb = provider.authorize(s.headers.get('location')!, {
      sub: 'usr_avatar_tester_01',
      email: 'avatar@example.com',
      emailVerified: true,
    })
    assert.equal((await h.request(cb, { jar })).status, 302)
    const userRow = (await h.db
      .prepare("SELECT id FROM platform_users WHERE email='avatar@example.com'")
      .first()) as { id: number }

    const setAvatarUrl = async (url: string) => {
      await h.db
        .prepare(
          'UPDATE identra_identity_links SET external_avatar_url=? WHERE user_id=?',
        )
        .bind(url, userRow.id)
        .run()
    }

    // Reject SSRF targets (private IPs, metadata, single-label hosts, non-HTTPS non-issuer)
    for (const blockedUrl of [
      'https://127.0.0.1/avatar.png',
      'https://10.0.0.5/avatar.png',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/avatar.png',
      'https://service.internal/avatar.png',
      'https://metadata/avatar.png',
      'https://intranet/avatar.png',
      'http://cdn.example.com/avatar.png',
    ]) {
      await setAvatarUrl(blockedUrl)
      const res = await h.request('/api/auth/identra/sync-avatar', {
        method: 'POST',
        jar,
      })
      assert.equal(res.status, 400, `Expected 400 for ${blockedUrl}`)
    }

    // Reject redirect (redirect: 'error')
    await setAvatarUrl(`${ISSUER_URL}/api/v1/avatars/usr_avatar_tester_01`)
    provider.setAvatarHandler((_url, init) => {
      if (init?.redirect === 'error') {
        throw new TypeError('redirect mode is set to error')
      }
      return Response.redirect('https://evil.example/avatar.png', 302)
    })
    const redirectRes = await h.request('/api/auth/identra/sync-avatar', {
      method: 'POST',
      jar,
    })
    assert.equal(redirectRes.status, 502)

    // Reject oversized (>300KB)
    const oversizedPng = Buffer.concat([
      VALID_PNG_BYTES.subarray(0, 8),
      Buffer.alloc(310 * 1024, 0),
    ])
    provider.setAvatarHandler(
      () =>
        new Response(oversizedPng, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    )
    const oversizedRes = await h.request('/api/auth/identra/sync-avatar', {
      method: 'POST',
      jar,
    })
    assert.equal(oversizedRes.status, 400)

    // Reject invalid magic bytes
    provider.setAvatarHandler(
      () =>
        new Response(Buffer.from('not-a-valid-png-payload'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    )
    const badMagicRes = await h.request('/api/auth/identra/sync-avatar', {
      method: 'POST',
      jar,
    })
    assert.equal(badMagicRes.status, 400)

    // Succeeds for valid issuer PNG and updates platform_users.image
    provider.setAvatarHandler(
      () =>
        new Response(VALID_PNG_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    )
    const pngRes = await h.request('/api/auth/identra/sync-avatar', {
      method: 'POST',
      jar,
    })
    assert.equal(pngRes.status, 200)
    const pngBody = await pngRes.json()
    assert.equal(pngBody.ok, true)
    assert.match(pngBody.image, /^data:image\/png;base64,/)
    assert.equal(
      (
        (await h.db
          .prepare('SELECT image FROM platform_users WHERE id=?')
          .bind(userRow.id)
          .first()) as { image: string }
      ).image,
      pngBody.image,
    )

    // Succeeds for valid issuer JPEG
    provider.setAvatarHandler(
      () =>
        new Response(VALID_JPEG_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }),
    )
    const jpegRes = await h.request('/api/auth/identra/sync-avatar', {
      method: 'POST',
      jar,
    })
    assert.equal(jpegRes.status, 200)
    const jpegBody = await jpegRes.json()
    assert.equal(jpegBody.ok, true)
    assert.match(jpegBody.image, /^data:image\/jpeg;base64,/)
    assert.equal(
      (
        (await h.db
          .prepare('SELECT image FROM platform_users WHERE id=?')
          .bind(userRow.id)
          .first()) as { image: string }
      ).image,
      jpegBody.image,
    )
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 8. Active RP-Initiated Logout (POST /prepare-logout)                       */
/* ========================================================================== */

test('8. Active RP-Initiated Logout returns endSessionUrl only in primary mode for active matching-issuer Identra sessions', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    // Create an Identra session and a local-only session
    const identraJar = new CookieJar()
    const s = await h.request('/api/auth/identra/login', { jar: identraJar })
    const cb = provider.authorize(s.headers.get('location')!, {
      sub: 'usr_rp_logout_01',
      email: 'rplogout@example.com',
      emailVerified: true,
      sid: 'ses_rp_logout_01',
    })
    assert.equal((await h.request(cb, { jar: identraJar })).status, 302)

    const localUser = await h.createVerifiedLocalUser({
      email: 'local-only-logout@example.com',
      password: 'LocalOnlyLogout!2026',
    })

    // Optional mode -> null
    const optionalRes = await (
      await h.request('/api/auth/identra/prepare-logout', {
        method: 'POST',
        jar: identraJar,
      })
    ).json()
    assert.deepEqual(optionalRes, { endSessionUrl: null })

    // Switch to primary mode
    await h.enableIdentraSso({ mode: 'primary' })

    // Unauthenticated -> null
    const unauthRes = await (
      await h.request('/api/auth/identra/prepare-logout', { method: 'POST' })
    ).json()
    assert.deepEqual(unauthRes, { endSessionUrl: null })

    // Local-only session in primary mode -> null
    const localRes = await (
      await h.request('/api/auth/identra/prepare-logout', {
        method: 'POST',
        jar: localUser.jar,
      })
    ).json()
    assert.deepEqual(localRes, { endSessionUrl: null })

    // Active Identra session in primary mode -> valid end_session_endpoint URL with id_token_hint & post_logout_redirect_uri
    const primaryRes = await (
      await h.request('/api/auth/identra/prepare-logout', {
        method: 'POST',
        jar: identraJar,
      })
    ).json()
    assert.ok(typeof primaryRes.endSessionUrl === 'string')
    const parsedEndSession = new URL(primaryRes.endSessionUrl)
    assert.equal(
      `${parsedEndSession.origin}${parsedEndSession.pathname}`,
      `${ISSUER_URL}/api/auth/oauth2/end-session`,
    )
    assert.equal(
      parsedEndSession.searchParams.get('post_logout_redirect_uri'),
      `${PORTAL_ORIGIN}/`,
    )
    assert.ok(
      parsedEndSession.searchParams.get('id_token_hint')?.split('.').length ===
        3,
      'id_token_hint must be decrypted JWT',
    )

    // Mismatched issuer in identra_session_meta -> null
    await h.db
      .prepare(
        "UPDATE identra_session_meta SET issuer='https://other-issuer.example'",
      )
      .run()
    const mismatchIssuerRes = await (
      await h.request('/api/auth/identra/prepare-logout', {
        method: 'POST',
        jar: identraJar,
      })
    ).json()
    assert.deepEqual(mismatchIssuerRes, { endSessionUrl: null })
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 9. Back-Channel Logout (POST /backchannel-logout)                          */
/* ========================================================================== */

test('9. Back-Channel Logout enforces no-store/no-cache on 200 & 400, validates token claims/typ/sig, deduplicates jti, and revokes sid vs sub', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    const loginWithSid = async (sid: string) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub: 'usr_bcl_01',
        email: 'bcl@example.com',
        emailVerified: true,
        sid,
      })
      assert.equal((await h.request(cb, { jar })).status, 302)
      return jar
    }

    const jar1 = await loginWithSid('ses_bcl_1')
    const jar2 = await loginWithSid('ses_bcl_2')
    const jar3 = await loginWithSid('ses_bcl_3')

    const postBcl = (logoutToken: string) =>
      h.request('/api/auth/identra/backchannel-logout', {
        method: 'POST',
        includeOrigin: false,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: logoutToken }).toString(),
      })

    const assertNoCacheHeaders = (res: Response) => {
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.equal(res.headers.get('pragma'), 'no-cache')
    }

    // Rejects nonce claim (400 + no-store + no-cache)
    const nonceRes = await postBcl(
      provider.signLogoutToken({
        sub: 'usr_bcl_01',
        sid: 'ses_bcl_1',
        nonce: 'forbidden-nonce',
      }),
    )
    assert.equal(nonceRes.status, 400)
    assertNoCacheHeaders(nonceRes)

    // Rejects invalid typ (JWT instead of logout+jwt)
    const wrongTypRes = await postBcl(
      provider.signLogoutToken(
        { sub: 'usr_bcl_01', sid: 'ses_bcl_1' },
        { typ: 'JWT' },
      ),
    )
    assert.equal(wrongTypRes.status, 400)
    assertNoCacheHeaders(wrongTypRes)

    // Rejects invalid signature (rogue P-256 key)
    const rogueKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const wrongSigRes = await postBcl(
      provider.signLogoutToken(
        { sub: 'usr_bcl_01', sid: 'ses_bcl_1' },
        { signingKey: rogueKey.privateKey },
      ),
    )
    assert.equal(wrongSigRes.status, 400)
    assertNoCacheHeaders(wrongSigRes)

    // Valid sid-scoped logout revokes ONLY ses_bcl_1, preserving ses_bcl_2 and ses_bcl_3
    const sidJti = 'bcl_jti_sid_001'
    const sidToken = provider.signLogoutToken({
      sub: 'usr_bcl_01',
      sid: 'ses_bcl_1',
      jti: sidJti,
    })
    const sidRes = await postBcl(sidToken)
    assert.equal(sidRes.status, 200)
    assertNoCacheHeaders(sidRes)
    assert.deepEqual(await sidRes.json(), { ok: true })

    const auth = h.createAuth()
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jar1.header() }),
      }),
      null,
      'ses_bcl_1 must be revoked',
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: jar2.header() }),
      }),
      'ses_bcl_2 must stay active',
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: jar3.header() }),
      }),
      'ses_bcl_3 must stay active',
    )

    // Deduplicates bcl:${jti} replay
    const replayRes = await postBcl(sidToken)
    assert.equal(replayRes.status, 200)
    assertNoCacheHeaders(replayRes)
    assert.deepEqual(await replayRes.json(), { ok: true, deduplicated: true })

    // Sub-only logout (sid omitted) revokes ALL remaining sessions for usr_bcl_01
    const subToken = provider.signLogoutToken({
      sub: 'usr_bcl_01',
      jti: 'bcl_jti_sub_all_002',
    })
    const subRes = await postBcl(subToken)
    assert.equal(subRes.status, 200)
    assertNoCacheHeaders(subRes)
    assert.deepEqual(await subRes.json(), { ok: true })

    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jar2.header() }),
      }),
      null,
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jar3.header() }),
      }),
      null,
    )
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 10. Security Webhooks (POST /webhook)                                      */
/* ========================================================================== */

test('10. Security webhooks: raw-body HMAC, dual-secret rotation, webhook.test probe, deduplication, ordering, and all 8 event types', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({
      mode: 'optional',
      webhookSecret: `${WEBHOOK_SECRET_CURRENT}\n${WEBHOOK_SECRET_PREVIOUS}`,
    })

    const loginSub = async (
      sub: string,
      email: string,
      sid: string,
      securityVersion = 1,
    ) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion,
      })
      const cbRes = await h.request(cb, { jar })
      assert.equal(cbRes.status, 302)
      assert.equal(cbRes.headers.get('location'), '/workspace')
      return jar
    }

    const postSignedWebhook = (
      payload: Record<string, unknown>,
      secret = WEBHOOK_SECRET_CURRENT,
      opts?: Parameters<typeof provider.signWebhook>[2],
    ) => {
      const signed = provider.signWebhook(payload, secret, opts)
      return h.request('/api/auth/identra/webhook', {
        method: 'POST',
        includeOrigin: false,
        headers: signed.headers,
        body: signed.rawBody,
      })
    }

    const now = Math.floor(Date.now() / 1000)
    const makeEvent = (
      type: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_${randomBytes(10).toString('hex')}`,
      type,
      iat: now,
      exp: now + 300,
      sub: 'usr_wh_main_01',
      securityVersion: 2,
      ...overrides,
    })

    // 10a. Negative verification tests (tampered body, expired timestamp, wrong aud, wrong iss)
    const tamperedRes = await postSignedWebhook(
      makeEvent('session.revoked', { sid: 'ses_x' }),
      WEBHOOK_SECRET_CURRENT,
      { tamperAfterSign: (raw) => raw.replace('ses_x', 'ses_y') },
    )
    assert.equal(tamperedRes.status, 401)

    const expiredTsRes = await postSignedWebhook(
      makeEvent('session.revoked', { sid: 'ses_x' }),
      WEBHOOK_SECRET_CURRENT,
      { timestamp: now - 600 },
    )
    assert.equal(expiredTsRes.status, 401)

    const wrongAudRes = await postSignedWebhook(
      makeEvent('session.revoked', { aud: 'cli_wrong_aud', sid: 'ses_x' }),
    )
    assert.equal(wrongAudRes.status, 401)

    const wrongIssRes = await postSignedWebhook(
      makeEvent('session.revoked', {
        iss: 'https://rogue.issuer.example',
        sid: 'ses_x',
      }),
    )
    assert.equal(wrongIssRes.status, 401)

    // 10b. webhook.test probe fallback accepted & deduplicated (including with previous secret!)
    const testProbePayload = {
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_probe_${randomBytes(6).toString('hex')}`,
      type: 'webhook.test',
      iat: now,
      exp: now + 300,
      data: { probe: true },
    }
    const probeRes1 = await postSignedWebhook(
      testProbePayload,
      WEBHOOK_SECRET_PREVIOUS,
    )
    assert.equal(probeRes1.status, 200)
    assert.deepEqual(await probeRes1.json(), {
      ok: true,
      eventType: 'webhook.test',
    })

    const probeRes2 = await postSignedWebhook(
      testProbePayload,
      WEBHOOK_SECRET_CURRENT,
    )
    assert.equal(probeRes2.status, 200)
    assert.deepEqual(await probeRes2.json(), {
      ok: true,
      deduplicated: true,
      eventType: 'webhook.test',
    })

    // 10c. All 8 security events + dual-secret rotation + deduplication + stale ordering
    const whJar1 = await loginSub(
      'usr_wh_main_01',
      'wh-main@example.com',
      'ses_wh_1',
    )
    const whJar2 = await loginSub(
      'usr_wh_main_01',
      'wh-main@example.com',
      'ses_wh_2',
    )
    const auth = h.createAuth()

    // 1) session.revoked (signed with previous secret -> dual-secret rotation!)
    const sessRevokedEvt = makeEvent('session.revoked', {
      sid: 'ses_wh_1',
      securityVersion: 1,
    })
    const srRes = await postSignedWebhook(
      sessRevokedEvt,
      WEBHOOK_SECRET_PREVIOUS,
    )
    assert.equal(srRes.status, 200)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar1.header() }),
      }),
      null,
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar2.header() }),
      }),
    )

    // Deduplicate wh:${jti}
    const srReplay = await postSignedWebhook(sessRevokedEvt)
    assert.equal(srReplay.status, 200)
    assert.deepEqual(await srReplay.json(), {
      ok: true,
      deduplicated: true,
      eventType: 'session.revoked',
    })

    // 2) user.sessions_revoked
    const usrRevokedRes = await postSignedWebhook(
      makeEvent('user.sessions_revoked', { securityVersion: 3 }),
    )
    assert.equal(usrRevokedRes.status, 200)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar2.header() }),
      }),
      null,
    )
    const linkAfterSessionsRevoked = await h.db
      .prepare(
        'SELECT last_security_version FROM identra_identity_links WHERE subject=?',
      )
      .bind('usr_wh_main_01')
      .first<{ last_security_version: number }>()
    assert.ok(linkAfterSessionsRevoked)
    assert.equal(linkAfterSessionsRevoked.last_security_version, 3)

    // 3) user.frozen (revokes sessions + status='frozen')
    const whJar3 = await loginSub(
      'usr_wh_main_01',
      'wh-main@example.com',
      'ses_wh_3',
      3,
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar3.header() }),
      }),
    )
    const frozenRes = await postSignedWebhook(
      makeEvent('user.frozen', { securityVersion: 5 }),
    )
    assert.equal(frozenRes.status, 200)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar3.header() }),
      }),
      null,
    )
    assert.equal(
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_main_01')
          .first()) as { status: string }
      ).status,
      'frozen',
    )

    // Stale ordering: user.unfrozen with securityVersion=4 (< 5) ignored without unfreezing!
    const staleUnfreezeRes = await postSignedWebhook(
      makeEvent('user.unfrozen', { securityVersion: 4 }),
    )
    assert.equal(staleUnfreezeRes.status, 200)
    const staleBody = await staleUnfreezeRes.json()
    assert.equal(staleBody.ok, true)
    assert.equal(staleBody.ignoredStale, true)
    assert.equal(
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_main_01')
          .first()) as { status: string }
      ).status,
      'frozen',
      'Stale event must NOT overwrite newer frozen state',
    )

    // 4) user.unfrozen (securityVersion=6 -> active)
    const unfrozenRes = await postSignedWebhook(
      makeEvent('user.unfrozen', { securityVersion: 6 }),
    )
    assert.equal(unfrozenRes.status, 200)
    assert.equal(
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_main_01')
          .first()) as { status: string }
      ).status,
      'active',
    )

    // 5) user.email_changed
    const emailChangedRes = await postSignedWebhook(
      makeEvent('user.email_changed', {
        securityVersion: 7,
        data: { email: 'new-ext@uniiem.example', emailVerified: true },
      }),
    )
    assert.equal(emailChangedRes.status, 200)
    const afterEmailLink = await h.db
      .prepare(
        'SELECT external_email, last_security_version FROM identra_identity_links WHERE subject=?',
      )
      .bind('usr_wh_main_01')
      .first<{
        external_email: string | null
        last_security_version: number
      }>()
    assert.ok(afterEmailLink)
    assert.equal(afterEmailLink.external_email, 'new-ext@uniiem.example')
    assert.equal(afterEmailLink.last_security_version, 7)

    // 6) user.deletion_requested (revokes sessions + sets status='frozen')
    const whJar4 = await loginSub(
      'usr_wh_main_01',
      'wh-main@example.com',
      'ses_wh_4',
      7,
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar4.header() }),
      }),
    )
    const delReqRes = await postSignedWebhook(
      makeEvent('user.deletion_requested', { securityVersion: 8 }),
    )
    assert.equal(delReqRes.status, 200)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: whJar4.header() }),
      }),
      null,
    )
    assert.equal(
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_main_01')
          .first()) as { status: string }
      ).status,
      'frozen',
    )

    // 7) user.deleted (sets status='revoked' and blocks future login with account_revoked)
    const deletedRes = await postSignedWebhook(
      makeEvent('user.deleted', { securityVersion: 9 }),
    )
    assert.equal(deletedRes.status, 200)
    assert.equal(
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_main_01')
          .first()) as { status: string }
      ).status,
      'revoked',
    )
    const deletedLoginJar = new CookieJar()
    const deletedLoginStart = await h.request('/api/auth/identra/login', {
      jar: deletedLoginJar,
    })
    const deletedLoginCb = provider.authorize(
      deletedLoginStart.headers.get('location')!,
      {
        sub: 'usr_wh_main_01',
        email: 'wh-main@example.com',
        emailVerified: true,
        sid: 'ses_wh_deleted_retry',
        securityVersion: 9,
      },
    )
    const deletedLoginCbRes = await h.request(deletedLoginCb, {
      jar: deletedLoginJar,
    })
    assert.equal(deletedLoginCbRes.status, 302)
    assert.equal(
      deletedLoginCbRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )

    // 8) grant.revoked (on a second active user -> revokes active sessions & blocks stale pre-revocation
    // callbacks, while keeping status='active' so fresh post-revocation re-consent succeeds)
    const grantJar = await loginSub(
      'usr_wh_grant_02',
      'wh-grant@example.com',
      'ses_grant_1',
    )
    const grantLinkRow = (await h.db
      .prepare('SELECT user_id FROM identra_identity_links WHERE subject=?')
      .bind('usr_wh_grant_02')
      .first()) as { user_id: number }
    const grantAuthCtx = await auth.$context
    const grantLocalSession = await grantAuthCtx.internalAdapter.createSession(
      String(grantLinkRow.user_id),
      false,
    )
    assert.ok(
      await h.db
        .prepare('SELECT id FROM platform_auth_sessions WHERE id=?')
        .bind(Number(grantLocalSession.id))
        .first(),
    )
    // Start an in-flight login BEFORE grant.revoked arrives
    const staleGrantJar = new CookieJar()
    const staleGrantStart = await h.request('/api/auth/identra/login', {
      jar: staleGrantJar,
    })
    const staleGrantAuthUrl = staleGrantStart.headers.get('location')!
    const staleGrantState = new URL(staleGrantAuthUrl).searchParams.get(
      'state',
    )!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(new Date(Date.now() - 10_000).toISOString(), staleGrantState)
      .run()

    const grantRes = await postSignedWebhook(
      makeEvent('grant.revoked', {
        sub: 'usr_wh_grant_02',
        securityVersion: 2,
      }),
    )
    assert.equal(grantRes.status, 200)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: grantJar.header() }),
      }),
      null,
    )
    assert.equal(
      await h.db
        .prepare('SELECT id FROM platform_auth_sessions WHERE id=?')
        .bind(Number(grantLocalSession.id))
        .first(),
      null,
      'grant.revoked must also revoke linked user sessions',
    )
    assert.equal(
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_grant_02')
          .first()) as { status: string }
      ).status,
      'active',
      'grant.revoked must keep link status active so re-consent can sign in again',
    )

    // Stale pre-revocation callback must still be rejected with account_revoked
    const staleGrantCb = provider.authorize(staleGrantAuthUrl, {
      sub: 'usr_wh_grant_02',
      email: 'wh-grant@example.com',
      emailVerified: true,
      sid: 'ses_grant_stale',
      securityVersion: 2,
    })
    const staleGrantCbRes = await h.request(staleGrantCb, {
      jar: staleGrantJar,
    })
    assert.equal(staleGrantCbRes.status, 302)
    assert.equal(
      staleGrantCbRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(staleGrantJar.get('__Host-chronoframe-auth'), undefined)

    // Fresh post-revocation re-consent login succeeds and mints a new session (even with older authTime)
    const reconsentGrantJar = new CookieJar()
    const reconsentGrantStart = await h.request('/api/auth/identra/login', {
      jar: reconsentGrantJar,
    })
    const reconsentGrantAuthUrl = reconsentGrantStart.headers.get('location')!
    const reconsentGrantState = new URL(reconsentGrantAuthUrl).searchParams.get(
      'state',
    )!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(new Date(Date.now() + 5_000).toISOString(), reconsentGrantState)
      .run()
    const reconsentGrantCb = provider.authorize(reconsentGrantAuthUrl, {
      sub: 'usr_wh_grant_02',
      email: 'wh-grant@example.com',
      emailVerified: true,
      sid: 'ses_grant_reconsent',
      authTime: Math.floor(Date.now() / 1000) - 3600,
      securityVersion: 2,
    })
    const reconsentGrantCbRes = await h.request(reconsentGrantCb, {
      jar: reconsentGrantJar,
    })
    assert.equal(reconsentGrantCbRes.status, 302)
    assert.equal(reconsentGrantCbRes.headers.get('location'), '/workspace')
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: reconsentGrantJar.header() }),
      }),
      'Fresh post-revocation re-consent login must mint a valid session',
    )

    // 9) Same-version ordering: grant.revoked must NOT advance last_security_version,
    // so delayed/out-of-order user.deleted, user.frozen, or user.deletion_requested at
    // the same securityVersion applies cleanly in both delivery orders
    const setupVersionedUser = async (
      sub: string,
      email: string,
      sid: string,
      version: number,
    ) => {
      await loginSub(sub, email, sid)
      await h.db
        .prepare(
          'UPDATE identra_identity_links SET last_security_version=? WHERE issuer=? AND subject=?',
        )
        .bind(version, ISSUER_URL, sub)
        .run()
    }

    // 9a) grant.revoked (v5) BEFORE user.deleted (v5) -> user.deleted still marks link revoked
    await setupVersionedUser(
      'usr_wh_order_gd',
      'wh-order-gd@example.com',
      'ses_order_gd',
      4,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('grant.revoked', {
            sub: 'usr_wh_order_gd',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterGrantOnly =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_gd',
      )
    assert.equal(afterGrantOnly?.status, 'active')
    assert.equal(
      afterGrantOnly?.lastSecurityVersion,
      4,
      'grant.revoked must not advance last_security_version',
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('user.deleted', {
            sub: 'usr_wh_order_gd',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterGrantThenDeleted =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_gd',
      )
    assert.equal(afterGrantThenDeleted?.status, 'revoked')
    assert.equal(afterGrantThenDeleted?.lastSecurityVersion, 5)

    // 9b) user.deleted (v5) BEFORE grant.revoked (v5) -> link remains revoked at v5
    await setupVersionedUser(
      'usr_wh_order_dg',
      'wh-order-dg@example.com',
      'ses_order_dg',
      4,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('user.deleted', {
            sub: 'usr_wh_order_dg',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('grant.revoked', {
            sub: 'usr_wh_order_dg',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterDeletedThenGrant =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_dg',
      )
    assert.equal(afterDeletedThenGrant?.status, 'revoked')
    assert.equal(afterDeletedThenGrant?.lastSecurityVersion, 5)

    // 9c) grant.revoked (v5) and user.frozen (v5) in BOTH delivery orders
    await setupVersionedUser(
      'usr_wh_order_gf',
      'wh-order-gf@example.com',
      'ses_order_gf',
      4,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('grant.revoked', {
            sub: 'usr_wh_order_gf',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('user.frozen', {
            sub: 'usr_wh_order_gf',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterGrantThenFrozen =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_gf',
      )
    assert.equal(afterGrantThenFrozen?.status, 'frozen')
    assert.equal(afterGrantThenFrozen?.lastSecurityVersion, 5)

    await setupVersionedUser(
      'usr_wh_order_fg',
      'wh-order-fg@example.com',
      'ses_order_fg',
      4,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('user.frozen', {
            sub: 'usr_wh_order_fg',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('grant.revoked', {
            sub: 'usr_wh_order_fg',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterFrozenThenGrant =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_fg',
      )
    assert.equal(afterFrozenThenGrant?.status, 'frozen')
    assert.equal(afterFrozenThenGrant?.lastSecurityVersion, 5)

    // 9d) grant.revoked (v5) and user.deletion_requested (v5) in BOTH delivery orders
    await setupVersionedUser(
      'usr_wh_order_gdr',
      'wh-order-gdr@example.com',
      'ses_order_gdr',
      4,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('grant.revoked', {
            sub: 'usr_wh_order_gdr',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('user.deletion_requested', {
            sub: 'usr_wh_order_gdr',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterGrantThenDelReq =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_gdr',
      )
    assert.equal(afterGrantThenDelReq?.status, 'frozen')
    assert.equal(afterGrantThenDelReq?.lastSecurityVersion, 5)

    await setupVersionedUser(
      'usr_wh_order_drg',
      'wh-order-drg@example.com',
      'ses_order_drg',
      4,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('user.deletion_requested', {
            sub: 'usr_wh_order_drg',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await postSignedWebhook(
          makeEvent('grant.revoked', {
            sub: 'usr_wh_order_drg',
            securityVersion: 5,
          }),
        )
      ).status,
      200,
    )
    const afterDelReqThenGrant =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_wh_order_drg',
      )
    assert.equal(afterDelReqThenGrant?.status, 'frozen')
    assert.equal(afterDelReqThenGrant?.lastSecurityVersion, 5)
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 11. Offline Revocation Reconciliation & Account Purge                      */
/* ========================================================================== */

test('11. Offline revocation reconciliation and full account purge without FK errors', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    const loginUser = async (
      sub: string,
      email: string,
      sid: string,
      securityVersion = 1,
    ) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion,
      })
      assert.equal((await h.request(cb, { jar })).status, 302)
      return jar
    }

    const jarFreeze = await loginUser(
      'usr_rec_freeze',
      'rec-freeze@example.com',
      'ses_rec_freeze',
      1,
    )
    const jarDelReq = await loginUser(
      'usr_rec_delreq',
      'rec-delreq@example.com',
      'ses_rec_delreq',
      1,
    )
    const jarRevBeforeOld = await loginUser(
      'usr_rec_cutoff',
      'rec-cutoff@example.com',
      'ses_rec_old',
      1,
    )
    const jarRevBeforeNew = await loginUser(
      'usr_rec_cutoff',
      'rec-cutoff@example.com',
      'ses_rec_new',
      1,
    )
    await loginUser(
      'usr_rec_unfreeze',
      'rec-unfreeze@example.com',
      'ses_rec_unf',
      2,
    )
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='frozen' WHERE subject='usr_rec_unfreeze'",
      )
      .run()
    const jarSessInactive = await loginUser(
      'usr_rec_sess',
      'rec-sess@example.com',
      'ses_rec_inactive',
      1,
    )
    const jarSessActive = await loginUser(
      'usr_rec_sess',
      'rec-sess@example.com',
      'ses_rec_active',
      1,
    )
    await loginUser(
      'usr_rec_stale_guard',
      'rec-stale@example.com',
      'ses_rec_stale',
      10,
    )

    // Backdate ses_rec_old to 2 hours ago, keep ses_rec_new at now
    const nowMs = Date.now()
    const cutoffIso = new Date(nowMs - 60 * 60_000).toISOString()
    await h.db
      .prepare(
        "UPDATE identra_session_meta SET created_at=? WHERE identra_sid='ses_rec_old'",
      )
      .bind(new Date(nowMs - 2 * 60 * 60_000).toISOString())
      .run()
    await h.db
      .prepare(
        "UPDATE identra_session_meta SET created_at=? WHERE identra_sid='ses_rec_new'",
      )
      .bind(new Date(nowMs).toISOString())
      .run()

    // Insert expired & fresh transient rows for pruning assertions
    const expiredIso = new Date(nowMs - 60_000).toISOString()
    const futureIso = new Date(nowMs + 600_000).toISOString()
    const oldEventIso = new Date(nowMs - 31 * 86_400_000).toISOString()
    await identraPlatform.createIdentraAuthTx(h.db, {
      state: 'expired_tx_state',
      purpose: 'login',
      nonce: 'n1',
      codeVerifier: 'v1',
      expiresAt: expiredIso,
    })
    await identraPlatform.createIdentraAuthTx(h.db, {
      state: 'fresh_tx_state',
      purpose: 'login',
      nonce: 'n2',
      codeVerifier: 'v2',
      expiresAt: futureIso,
    })
    await identraPlatform.createIdentraPendingOnboarding(h.db, {
      token: 'ob_expired_token_1234',
      issuer: ISSUER_URL,
      subject: 'usr_exp',
      expiresAt: expiredIso,
    })
    await identraPlatform.createIdentraPendingOnboarding(h.db, {
      token: 'ob_fresh_token_1234',
      issuer: ISSUER_URL,
      subject: 'usr_fresh',
      expiresAt: futureIso,
    })
    await identraPlatform.recordIdentraProcessedEvent(h.db, {
      eventId: 'wh:evt_old_prune_01',
      eventType: 'session.revoked',
      issuer: ISSUER_URL,
      processedAt: oldEventIso,
    })
    await identraPlatform.recordIdentraProcessedEvent(h.db, {
      eventId: 'wh:evt_recent_keep_01',
      eventType: 'session.revoked',
      issuer: ISSUER_URL,
      processedAt: new Date(nowMs).toISOString(),
    })

    provider.setRevocationHandler(() =>
      Response.json({
        checkedAt: new Date(nowMs).toISOString(),
        subjects: [
          {
            sub: 'usr_rec_freeze',
            frozen: true,
            deletionRequested: false,
            securityVersion: 4,
            revokedBefore: null,
          },
          {
            sub: 'usr_rec_delreq',
            frozen: false,
            deletionRequested: true,
            securityVersion: 4,
            revokedBefore: null,
          },
          {
            sub: 'usr_rec_cutoff',
            frozen: false,
            deletionRequested: false,
            securityVersion: 2,
            revokedBefore: cutoffIso,
          },
          {
            sub: 'usr_rec_unfreeze',
            frozen: false,
            deletionRequested: false,
            securityVersion: 5,
            revokedBefore: null,
          },
          {
            sub: 'usr_rec_stale_guard',
            frozen: true,
            deletionRequested: false,
            securityVersion: 4, // stale vs local last_security_version=10 -> must NOT re-freeze!
            revokedBefore: null,
          },
        ],
        sessions: [
          {
            sid: 'ses_rec_inactive',
            active: false,
            revokedAt: new Date(nowMs - 5_000).toISOString(),
          },
          { sid: 'ses_rec_active', active: true, revokedAt: null },
        ],
      }),
    )

    const report = await reconcileIdentraRevocations(h.db, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      now: nowMs,
      fetch: provider.mockFetch,
    })
    assert.equal(report.skipped, false)
    assert.equal(report.frozenCount, 2)
    assert.equal(report.unfrozenCount, 1)
    assert.ok(report.revokedSessions >= 4)
    assert.equal(report.pruned.authTxDeleted, 1)
    assert.equal(report.pruned.pendingOnboardingDeleted, 1)
    assert.equal(report.pruned.processedEventsDeleted, 1)

    const auth = h.createAuth()
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarFreeze.header() }),
      }),
      null,
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarDelReq.header() }),
      }),
      null,
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarRevBeforeOld.header() }),
      }),
      null,
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarRevBeforeNew.header() }),
      }),
      'Session newer than revokedBefore must survive',
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarSessInactive.header() }),
      }),
      null,
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarSessActive.header() }),
      }),
      'Active session must survive',
    )
    assert.equal(
      (
        (await h.db
          .prepare(
            "SELECT status FROM identra_identity_links WHERE subject='usr_rec_unfreeze'",
          )
          .first()) as { status: string }
      ).status,
      'active',
    )
    assert.equal(
      (
        (await h.db
          .prepare(
            "SELECT status FROM identra_identity_links WHERE subject='usr_rec_stale_guard'",
          )
          .first()) as { status: string }
      ).status,
      'active',
      'Stale securityVersion in reconciliation must not re-freeze a newer active link',
    )
    assert.ok(
      await h.db
        .prepare(
          "SELECT state FROM identra_auth_tx WHERE state='fresh_tx_state'",
        )
        .first(),
    )
    assert.ok(
      await h.db
        .prepare(
          "SELECT token FROM identra_pending_onboarding WHERE token='ob_fresh_token_1234'",
        )
        .first(),
    )
    assert.ok(
      await h.db
        .prepare(
          "SELECT event_id FROM identra_processed_events WHERE event_id='wh:evt_recent_keep_01'",
        )
        .first(),
    )

    // 11b. purgeAccounts cleanly purges a user referenced by all Identra tables + identra_sso_config.updated_by
    const purgeTarget = (await h.db
      .prepare(
        "SELECT id FROM platform_users WHERE email='rec-sess@example.com'",
      )
      .first()) as { id: number }
    await identraPlatform.createIdentraAuthTx(h.db, {
      state: 'purge_initiator_tx',
      purpose: 'link',
      nonce: 'n_purge',
      codeVerifier: 'v_purge',
      initiatorUserId: purgeTarget.id,
      expiresAt: futureIso,
    })
    await identraPlatform.createIdentraPendingOnboarding(h.db, {
      token: 'ob_purge_conflict_1234',
      issuer: ISSUER_URL,
      subject: 'usr_purge_conflict',
      conflictUserId: purgeTarget.id,
      expiresAt: futureIso,
    })
    await identraUtils.storeOnboardingEmailCode(
      h.db,
      h.authSecret,
      'ob_purge_conflict_1234',
      'claim_email',
      nowMs,
    )
    await identraUtils.storeOnboardingEmailCode(
      h.db,
      h.authSecret,
      'ob_purge_conflict_1234',
      'email_2fa',
      nowMs,
    )
    await h.db
      .prepare("UPDATE identra_sso_config SET updated_by=? WHERE id='default'")
      .bind(purgeTarget.id)
      .run()
    await h.db
      .prepare(
        "INSERT INTO platform_account_deletions(user_id,generation,state,source,reason,marked_at,purge_at,previous_suspended,previous_reason,next_attempt_at) VALUES(?,'gen-purge','marked','admin','Purge test',?,?,0,'',?)",
      )
      .bind(purgeTarget.id, nowMs - 10_000, nowMs - 1_000, nowMs - 1_000)
      .run()

    await purgeAccounts(
      h.db,
      { domains: async () => true, storage: async () => true },
      nowMs,
    )

    assert.equal(
      await h.db
        .prepare('SELECT id FROM platform_users WHERE id=?')
        .bind(purgeTarget.id)
        .first(),
      null,
      'Purged user must be completely deleted',
    )
    assert.equal(
      await h.db
        .prepare('SELECT id FROM identra_identity_links WHERE user_id=?')
        .bind(purgeTarget.id)
        .first(),
      null,
    )
    assert.equal(
      await h.db
        .prepare('SELECT state FROM identra_auth_tx WHERE initiator_user_id=?')
        .bind(purgeTarget.id)
        .first(),
      null,
    )
    assert.equal(
      await h.db
        .prepare(
          'SELECT token FROM identra_pending_onboarding WHERE conflict_user_id=?',
        )
        .bind(purgeTarget.id)
        .first(),
      null,
    )
    assert.equal(
      await h.db
        .prepare(
          "SELECT id FROM platform_verifications WHERE identifier IN ('identra-claim-email:ob_purge_conflict_1234','identra-claim-2fa:ob_purge_conflict_1234')",
        )
        .first(),
      null,
      'Onboarding claim OTP rows must be purged with the account',
    )
    assert.equal(
      (
        (await h.db
          .prepare(
            "SELECT updated_by FROM identra_sso_config WHERE id='default'",
          )
          .first()) as { updated_by: number | null }
      ).updated_by,
      null,
      'identra_sso_config.updated_by must be nulled on purge',
    )
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 12. Frontend / i18n / Boundary Regression Checks                           */
/* ========================================================================== */

test('12. Frontend, i18n, boundary, returnTo, and complete.vue watcher regression checks', async () => {
  // 12a. platform-boundary.ts allows all 13 /api/auth/identra/* paths and blocks unknown paths
  const boundarySource = readFileSync(
    new URL(
      '../apps/cloud/server/middleware/platform-boundary.ts',
      import.meta.url,
    ),
    'utf8',
  ).replace(/^import[^\n]*\n/gm, '')
  const boundaryCode = ts.transpileModule(boundarySource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  const boundaryHandler = new Function(
    'exports',
    'isProcessorAction',
    'accountRouteAllowed',
    'defineEventHandler',
    'setResponseHeader',
    'getRequestURL',
    'createError',
    boundaryCode + ';return exports.default',
  )(
    {},
    processorContracts.isProcessorAction,
    accountRoutes.accountRouteAllowed,
    (fn: unknown) => fn,
    () => {},
    (event: { path: string }) => new URL(event.path, PORTAL_ORIGIN),
    (value: unknown) => value,
  )

  const allowedIdentraPaths = [
    '/api/auth/identra/config',
    '/api/auth/identra/login',
    '/api/auth/identra/link',
    '/api/auth/identra/link/status',
    '/api/auth/identra/callback',
    '/api/auth/identra/onboarding/ob_validToken_123456',
    '/api/auth/identra/onboarding/send-code',
    '/api/auth/identra/complete-onboarding',
    '/api/auth/identra/sync-avatar',
    '/api/auth/identra/prepare-logout',
    '/api/auth/identra/backchannel-logout',
    '/api/auth/identra/webhook',
  ]
  for (const path of allowedIdentraPaths) {
    assert.doesNotThrow(
      () => boundaryHandler({ path, method: 'GET' }),
      `Expected boundary to allow GET ${path}`,
    )
    assert.doesNotThrow(
      () => boundaryHandler({ path, method: 'POST' }),
      `Expected boundary to allow POST ${path}`,
    )
  }
  assert.doesNotThrow(() =>
    boundaryHandler({ path: '/api/auth/identra/link', method: 'DELETE' }),
  )
  for (const blockedPath of [
    '/api/auth/identra',
    '/api/auth/identra/unknown',
    '/api/auth/identra/onboarding/short',
    '/api/auth/identra/onboarding/bad%20token',
    '/api/auth/identra/link/extra',
  ]) {
    assert.throws(
      () => boundaryHandler({ path: blockedPath, method: 'GET' }),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        'statusCode' in error &&
        error.statusCode === 503,
      `Expected boundary to block ${blockedPath}`,
    )
  }

  // 12b. identraError() maps all 22 IDENTRA_ERROR_CODES in EN & zh-Hans without leaking raw strings
  assert.equal(IDENTRA_ERROR_CODES.length, 22)
  const locales = Object.fromEntries(
    ['en', 'zh-Hans'].map((locale) => [
      locale,
      JSON.parse(
        readFileSync(
          new URL(`../apps/cloud/i18n/locales/${locale}.json`, import.meta.url),
          'utf8',
        ),
      ),
    ]),
  )
  const makeT =
    (locale: string) =>
    (key: string, params?: Record<string, unknown>): string => {
      const value = key
        .split('.')
        .reduce((acc, part) => acc?.[part], locales[locale])
      assert.equal(
        typeof value,
        'string',
        `Missing ${locale} translation key: ${key}`,
      )
      return params?.label
        ? value.replaceAll('{label}', String(params.label))
        : value
    }

  for (const locale of ['en', 'zh-Hans']) {
    const t = makeT(locale)
    for (const code of IDENTRA_ERROR_CODES) {
      const expected = t(`cloud.identra.errors.${code}`, {
        label: 'Uniiem Custom',
      })
      const msg = identraError(code, t, 'Uniiem Custom')
      assert.equal(
        msg,
        expected,
        `${locale} ${code} must match cloud.identra.errors.${code}`,
      )
      assert.ok(msg.length > 5, `${locale} ${code} must be non-empty`)
      assert.ok(
        !msg.includes('{label}'),
        `${locale} ${code} must interpolate {label}`,
      )
      assert.equal(
        /[\u3400-\u9fff]/.test(msg),
        locale === 'zh-Hans',
        `${locale} ${code} script mismatch: ${msg}`,
      )
      const viaAccountError = accountError(
        {
          data: {
            code,
            message: 'RAW_INTERNAL_PROVIDER_SECRET_DETAIL',
          },
        },
        t,
        { label: 'Uniiem Custom' },
      )
      assert.equal(viaAccountError, expected)
      assert.ok(
        !viaAccountError.includes('RAW_INTERNAL_PROVIDER_SECRET_DETAIL'),
      )
    }
    const unknownMsg = identraError('RAW_LEAKED_PROVIDER_ERROR', t, 'Uniiem ID')
    assert.equal(
      unknownMsg,
      t('cloud.identra.errors.callback_failed', { label: 'Uniiem ID' }),
    )
    assert.ok(!unknownMsg.includes('RAW_LEAKED_PROVIDER_ERROR'))
  }

  // 12c. sanitizeIdentraReturnTo (both client & server) blocks open redirects & auth loops
  for (const dangerous of [
    '//evil.com',
    'https://evil.com/steal',
    'http://evil.com',
    'javascript:alert(1)',
    '/\\evil.com',
    '/workspace\r\nSet-Cookie: a=b',
    '/signin',
    '/signin?next=/workspace',
    '/signup',
    '/auth/identra/complete?token=ob_123',
    '/forgot-password',
    '/reset-password',
    '/api/auth/session',
  ]) {
    assert.equal(
      sanitizeClientIdentraReturnTo(dangerous),
      '/workspace',
      `client sanitize failed for ${dangerous}`,
    )
    assert.equal(
      sanitizeServerIdentraReturnTo(dangerous, PORTAL_ORIGIN),
      '/workspace',
      `server sanitize failed for ${dangerous}`,
    )
  }
  assert.equal(
    sanitizeClientIdentraReturnTo('/account/plan?plan=pro#billing'),
    '/account/plan?plan=pro#billing',
  )
  assert.equal(
    sanitizeServerIdentraReturnTo(
      '/account/plan?plan=pro#billing',
      PORTAL_ORIGIN,
    ),
    '/account/plan?plan=pro#billing',
  )

  // 12d. complete.vue token watcher does NOT depend on i18n `t` (no refetch on locale change)
  const completeSfc = readFileSync(
    new URL(
      '../apps/cloud/app/pages/auth/identra/complete.vue',
      import.meta.url,
    ),
    'utf8',
  )
  const scriptSource = completeSfc
    .split('<script setup lang="ts">')[1]!
    .split('</script>')[0]!
  assert.match(scriptSource, /watch\(\s*token\s*,/)
  assert.doesNotMatch(scriptSource, /watch\(\s*\[[^\]]*\bt\b/)

  // Execute complete.vue setup script in isolation and verify changing locale/t triggers 0 extra fetches
  const strippedScript = scriptSource.replace(
    /^import[\s\S]*?from ['"][^'"]+['"]\s*$/gm,
    '',
  )
  const completeCode = ts.transpileModule(strippedScript, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText

  const localeRef = ref('en')
  const routeQuery = ref<{ token?: string }>({ token: 'ob_watcher_test_01' })
  let fetchCount = 0
  let mountCb: (() => void) | null = null

  const deps = {
    ref,
    computed,
    watch,
    onMounted: (fn: () => void) => {
      mountCb = fn
    },
    onBeforeUnmount: () => {},
    isIdentraErrorCode: identraContracts.isIdentraErrorCode,
    normalizeIdentraButtonLabel: identraContracts.normalizeIdentraButtonLabel,
    accountError,
    identraError,
    useI18n: () => ({
      t: (key: string) => `${localeRef.value}:${key}`,
    }),
    useRoute: () => ({
      get query() {
        return routeQuery.value
      },
    }),
    useSeoMeta: () => {},
    useCloudCodeCooldown: () => ({ remaining: ref(0), start: () => {} }),
    sanitizeIdentraReturnTo: sanitizeClientIdentraReturnTo,
    navigateTo: async () => {},
    $fetch: async () => {
      fetchCount += 1
      return {
        mode: 'claim',
        buttonLabel: 'Uniiem ID',
        externalEmail: 'u@example.com',
        externalEmailVerified: true,
        externalName: 'User',
        externalAvatarUrl: null,
        existingEmail: 'u@example.com',
        hasPassword: true,
        twoFactorEnabled: false,
        emailTwoFactorEnabled: false,
        preferredTwoFactorMethod: null,
        returnTo: '/workspace',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    },
  }

  new Function(...Object.keys(deps), completeCode)(...Object.values(deps))
  mountCb!()
  await nextTick()
  await new Promise((r) => setImmediate(r))
  assert.equal(fetchCount, 1)

  // Switching locale must NOT trigger another onboarding fetch
  localeRef.value = 'zh-Hans'
  await nextTick()
  await new Promise((r) => setImmediate(r))
  assert.equal(fetchCount, 1)

  // Changing token DOES trigger a new fetch
  routeQuery.value = { token: 'ob_watcher_test_02' }
  await nextTick()
  await new Promise((r) => setImmediate(r))
  assert.equal(fetchCount, 2)
})

/* ========================================================================== */
/* 13. Backend Security, Concurrency & Retry Regressions (#1-#6, #9-#12)      */
/* ========================================================================== */

test('13. Backend security regressions: login CSRF binding, freeze/session race, conditional link CAS, stale claim invalidation, retryable logout/webhooks, preserved next, atomic backup code, avatar stream timeout, and reconcile unfreeze CAS', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })

    const auth = h.createAuth()

    // 13a. Login CSRF browser-binding cookie (#1)
    const victimJar = new CookieJar()
    const victimStart = await h.request('/api/auth/identra/login', {
      jar: victimJar,
    })
    assert.equal(victimStart.status, 302)
    const victimAuthUrl = victimStart.headers.get('location')!
    const victimState = new URL(victimAuthUrl).searchParams.get('state')!
    const victimBinding = victimJar.get(identraUtils.IDENTRA_TX_BINDING_COOKIE)!
    assert.ok(victimBinding)

    const victimCallbackUrl = provider.authorize(victimAuthUrl, {
      sub: 'usr_csrf_victim_01',
      email: 'csrf-victim@example.com',
      emailVerified: true,
      sid: 'ses_csrf_victim_01',
    })

    // Missing cookie -> invalid_request without consuming identra_auth_tx
    const missingCookieRes = await h.request(victimCallbackUrl)
    assert.equal(missingCookieRes.status, 302)
    assert.equal(
      missingCookieRes.headers.get('location'),
      '/signin?identra_error=invalid_request',
    )
    const txAfterMissing = await h.db
      .prepare('SELECT consumed_at FROM identra_auth_tx WHERE state=?')
      .bind(victimState)
      .first<{ consumed_at: string | null }>()
    assert.equal(txAfterMissing?.consumed_at, null)

    // Valid binding cookie for a DIFFERENT state -> invalid_request, tx unconsumed, other cookie preserved
    const otherJar = new CookieJar()
    const otherStart = await h.request('/api/auth/identra/login', {
      jar: otherJar,
    })
    assert.equal(otherStart.status, 302)
    const otherBinding = otherJar.get(identraUtils.IDENTRA_TX_BINDING_COOKIE)!
    assert.ok(otherBinding)

    const mismatchCookieRes = await h.request(victimCallbackUrl, {
      jar: otherJar,
    })
    assert.equal(mismatchCookieRes.status, 302)
    assert.equal(
      mismatchCookieRes.headers.get('location'),
      '/signin?identra_error=invalid_request',
    )
    assert.equal(
      otherJar.get(identraUtils.IDENTRA_TX_BINDING_COOKIE),
      otherBinding,
      'Valid cookie belonging to another state must not be cleared',
    )
    const txAfterMismatch = await h.db
      .prepare('SELECT consumed_at FROM identra_auth_tx WHERE state=?')
      .bind(victimState)
      .first<{ consumed_at: string | null }>()
    assert.equal(txAfterMismatch?.consumed_at, null)

    // Corrupt cookie -> invalid_request, corrupt cookie cleared, tx still unconsumed
    const corruptJar = new CookieJar()
    corruptJar.set(
      identraUtils.IDENTRA_TX_BINDING_COOKIE,
      'login.tampered.deadbeef',
    )
    const corruptCookieRes = await h.request(victimCallbackUrl, {
      jar: corruptJar,
    })
    assert.equal(corruptCookieRes.status, 302)
    assert.equal(
      corruptCookieRes.headers.get('location'),
      '/signin?identra_error=invalid_request',
    )
    assert.equal(
      corruptJar.get(identraUtils.IDENTRA_TX_BINDING_COOKIE),
      undefined,
      'Corrupt binding cookie must be cleared',
    )
    const txAfterCorrupt = await h.db
      .prepare('SELECT consumed_at FROM identra_auth_tx WHERE state=?')
      .bind(victimState)
      .first<{ consumed_at: string | null }>()
    assert.equal(txAfterCorrupt?.consumed_at, null)

    // Matching browser finishes login cleanly, then replay with captured binding cookie -> transaction_expired
    const validCsrfRes = await h.request(victimCallbackUrl, { jar: victimJar })
    assert.equal(validCsrfRes.status, 302)
    assert.equal(validCsrfRes.headers.get('location'), '/workspace')
    const txAfterValid = await h.db
      .prepare('SELECT consumed_at FROM identra_auth_tx WHERE state=?')
      .bind(victimState)
      .first<{ consumed_at: string | null }>()
    assert.ok(txAfterValid?.consumed_at)

    const replayCapturedJar = new CookieJar()
    replayCapturedJar.set(identraUtils.IDENTRA_TX_BINDING_COOKIE, victimBinding)
    const replayCapturedRes = await h.request(victimCallbackUrl, {
      jar: replayCapturedJar,
    })
    assert.equal(replayCapturedRes.status, 302)
    assert.equal(
      replayCapturedRes.headers.get('location'),
      '/signin?identra_error=transaction_expired',
    )

    // 13b. Freeze/revoke vs mintIdentraPlatformSession race guard (#2) & conditional upsertIdentraIdentityLink (#6)
    const raceUser = await h.db
      .prepare(
        "SELECT id FROM platform_users WHERE email='csrf-victim@example.com'",
      )
      .first<{ id: number }>()
    assert.ok(raceUser)

    // Revoke any existing session from 13a so we can assert zero residual sessions after race rollback
    await h.db
      .prepare('DELETE FROM platform_auth_sessions WHERE user_id=?')
      .bind(raceUser.id)
      .run()
    await h.db
      .prepare('DELETE FROM identra_session_meta WHERE subject=?')
      .bind('usr_csrf_victim_01')
      .run()

    const runMintRace = async (concurrentStatus: 'frozen' | 'revoked') => {
      await h.db
        .prepare(
          "UPDATE identra_identity_links SET status='active', last_security_version=2 WHERE issuer=? AND subject=?",
        )
        .bind(ISSUER_URL, 'usr_csrf_victim_01')
        .run()

      let flipped = false
      const racingDb = new Proxy(h.db, {
        get(target, prop, receiver) {
          if (prop === 'prepare') {
            return (sql: string) => {
              const stmt = target.prepare(sql)
              if (!sql.includes('INSERT INTO identra_session_meta')) return stmt
              return new Proxy(stmt, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === 'bind') {
                    return (...values: (string | number | null)[]) => {
                      const bound = sTarget.bind(...values)
                      return new Proxy(bound, {
                        get(bTarget, bProp, bReceiver) {
                          if (bProp === 'run') {
                            return async () => {
                              const res = await bTarget.run()
                              if (!flipped) {
                                flipped = true
                                await target
                                  .prepare(
                                    'UPDATE identra_identity_links SET status=?, last_security_version=5 WHERE issuer=? AND subject=?',
                                  )
                                  .bind(
                                    concurrentStatus,
                                    ISSUER_URL,
                                    'usr_csrf_victim_01',
                                  )
                                  .run()
                              }
                              return res
                            }
                          }
                          const bVal = Reflect.get(bTarget, bProp, bReceiver)
                          return typeof bVal === 'function'
                            ? bVal.bind(bTarget)
                            : bVal
                        },
                      })
                    }
                  }
                  const sVal = Reflect.get(sTarget, sProp, sReceiver)
                  return typeof sVal === 'function' ? sVal.bind(sTarget) : sVal
                },
              })
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })

      let caughtError: unknown = null
      const miniApp = h3.createApp()
      miniApp.use(
        h3.defineEventHandler(async (event) => {
          try {
            await identraUtils.mintIdentraPlatformSession(
              event,
              h.createAuth(),
              racingDb,
              {
                userId: raceUser.id,
                issuer: ISSUER_URL,
                subject: 'usr_csrf_victim_01',
                identraSid: `ses_race_${concurrentStatus}`,
                securityVersion: 2,
                encryptionSecret: h.storageSecret,
              },
            )
            return { ok: true }
          } catch (error) {
            caughtError = error
            return { ok: false }
          }
        }),
      )
      const raceRes = await h3.toWebHandler(miniApp)(
        new Request(`${PORTAL_ORIGIN}/internal-race-probe`),
      )
      assert.equal(flipped, true, 'Simulated concurrent freeze/revoke must run')
      assert.ok(caughtError instanceof identraUtils.IdentraRouteError)
      assert.equal(caughtError.statusCode, 403)
      assert.equal(
        caughtError.code,
        concurrentStatus === 'frozen' ? 'account_frozen' : 'account_revoked',
      )
      assert.equal(
        raceRes.headers
          .getSetCookie()
          .find((c) => c.startsWith('__Host-chronoframe-auth=')),
        undefined,
        'No auth cookie may be issued when concurrent freeze/revoke raced',
      )
      const residualSess = await h.db
        .prepare('SELECT id FROM platform_auth_sessions WHERE user_id=?')
        .bind(raceUser.id)
        .first()
      assert.equal(residualSess, null, 'Minted session row must be cleaned up')
      const residualMeta = await h.db
        .prepare('SELECT session_id FROM identra_session_meta WHERE subject=?')
        .bind('usr_csrf_victim_01')
        .first()
      assert.equal(residualMeta, null, 'Session meta row must be cleaned up')
    }

    await runMintRace('frozen')
    await runMintRace('revoked')

    // Conditional upsertIdentraIdentityLink (#6): refuses stale reactivation of frozen/revoked link
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='frozen', last_security_version=5 WHERE issuer=? AND subject=?",
      )
      .bind(ISSUER_URL, 'usr_csrf_victim_01')
      .run()
    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_csrf_victim_01',
        userId: raceUser.id,
        status: 'active',
        lastSecurityVersion: 6,
        expectedExisting: null,
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'account_frozen',
    )
    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_csrf_victim_01',
        userId: raceUser.id,
        status: 'active',
        lastSecurityVersion: 6,
        expectedExisting: { status: 'active', lastSecurityVersion: 2 },
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'account_frozen',
    )
    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_csrf_victim_01',
        userId: raceUser.id,
        status: 'active',
        lastSecurityVersion: 6,
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'account_frozen',
    )

    // Revoked link: stale expectedExisting fails, matching observed revoked relink succeeds
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='revoked', last_security_version=6 WHERE issuer=? AND subject=?",
      )
      .bind(ISSUER_URL, 'usr_csrf_victim_01')
      .run()
    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_csrf_victim_01',
        userId: raceUser.id,
        status: 'active',
        lastSecurityVersion: 7,
        expectedExisting: { status: 'revoked', lastSecurityVersion: 5 },
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'account_revoked',
    )
    const relinked = await identraPlatform.upsertIdentraIdentityLink(h.db, {
      issuer: ISSUER_URL,
      subject: 'usr_csrf_victim_01',
      userId: raceUser.id,
      status: 'active',
      lastSecurityVersion: 7,
      expectedExisting: { status: 'revoked', lastSecurityVersion: 6 },
    })
    assert.equal(relinked.status, 'active')
    assert.equal(relinked.lastSecurityVersion, 7)

    // Stale active version CAS -> link_state_changed
    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_csrf_victim_01',
        userId: raceUser.id,
        status: 'active',
        lastSecurityVersion: 8,
        expectedExisting: { status: 'active', lastSecurityVersion: 6 },
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'link_state_changed',
    )

    // 13c. Security event invalidating identra_pending_onboarding & blocking stale claim reactivation (#3)
    const triggerClaimWithVersion = async (
      email: string,
      sub: string,
      securityVersion: number,
    ) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid: `ses_${sub}_${randomBytes(3).toString('hex')}`,
        securityVersion,
      })
      const res = await h.request(cb, { jar })
      assert.equal(res.status, 302)
      const loc = res.headers.get('location')!
      assert.match(loc, /^\/auth\/identra\/complete\?token=ob_/)
      return new URL(loc, PORTAL_ORIGIN).searchParams.get('token')!
    }

    const postWebhook = (payload: Record<string, unknown>) => {
      const signed = provider.signWebhook(payload, WEBHOOK_SECRET_CURRENT)
      return h.request('/api/auth/identra/webhook', {
        method: 'POST',
        includeOrigin: false,
        headers: signed.headers,
        body: signed.rawBody,
      })
    }

    const nowSec = Math.floor(Date.now() / 1000)
    const staleClaimPwd = 'StaleClaimPassword!2026'
    await h.createVerifiedLocalUser({
      email: 'stale-claim-prelink@example.com',
      password: staleClaimPwd,
    })
    const obPreLink1 = await triggerClaimWithVersion(
      'stale-claim-prelink@example.com',
      'usr_prelink_sec_01',
      2,
    )
    const obPreLink2 = await triggerClaimWithVersion(
      'stale-claim-prelink@example.com',
      'usr_prelink_sec_01',
      2,
    )

    // Deliver user.frozen webhook BEFORE any identra_identity_links row exists
    const preLinkFreezeRes = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_prelink_freeze_${randomBytes(6).toString('hex')}`,
      type: 'user.frozen',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_prelink_sec_01',
      securityVersion: 3,
    })
    assert.equal(preLinkFreezeRes.status, 200)

    for (const tok of [obPreLink1, obPreLink2]) {
      const row = await h.db
        .prepare(
          'SELECT consumed_at FROM identra_pending_onboarding WHERE token=?',
        )
        .bind(tok)
        .first<{ consumed_at: string | null }>()
      assert.ok(
        row?.consumed_at,
        'Pre-link security webhook must invalidate pending onboarding claims',
      )
      const completeRes = await h.request(
        '/api/auth/identra/complete-onboarding',
        {
          method: 'POST',
          body: { token: tok, password: staleClaimPwd },
        },
      )
      assert.equal(completeRes.status, 410)
      assert.equal((await completeRes.json()).code, 'onboarding_expired')
    }

    // Stale claim against concurrently frozen / revoked / superseded link is rejected without reactivation
    const staleClaim2Pwd = 'StaleClaimTwoPassword!2026'
    const staleUser2 = await h.createVerifiedLocalUser({
      email: 'stale-claim-link@example.com',
      password: staleClaim2Pwd,
    })
    const obStaleLink = await triggerClaimWithVersion(
      'stale-claim-link@example.com',
      'usr_stale_claim_link_01',
      2,
    )
    await identraPlatform.upsertIdentraIdentityLink(h.db, {
      issuer: ISSUER_URL,
      subject: 'usr_stale_claim_link_01',
      userId: staleUser2.userId,
      status: 'frozen',
      lastSecurityVersion: 3,
      expectedExisting: null,
    })
    const frozenClaimRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: obStaleLink, password: staleClaim2Pwd },
      },
    )
    assert.equal(frozenClaimRes.status, 403)
    assert.equal((await frozenClaimRes.json()).code, 'account_frozen')
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_stale_claim_link_01',
        )
      )?.status,
      'frozen',
    )

    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='revoked', last_security_version=4 WHERE issuer=? AND subject=?",
      )
      .bind(ISSUER_URL, 'usr_stale_claim_link_01')
      .run()
    const revokedClaimRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: obStaleLink, password: staleClaim2Pwd },
      },
    )
    assert.equal(revokedClaimRes.status, 403)
    assert.equal((await revokedClaimRes.json()).code, 'account_revoked')

    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='active', last_security_version=5 WHERE issuer=? AND subject=?",
      )
      .bind(ISSUER_URL, 'usr_stale_claim_link_01')
      .run()
    const supersededClaimRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: obStaleLink, password: staleClaim2Pwd },
      },
    )
    assert.equal(supersededClaimRes.status, 410)
    assert.equal((await supersededClaimRes.json()).code, 'onboarding_expired')

    // Completing one claim invalidates sibling pending claims for the same subject
    const sibPwd = 'SiblingClaimPass!2026'
    await h.createVerifiedLocalUser({
      email: 'sibling-claim@example.com',
      password: sibPwd,
    })
    const obSib1 = await triggerClaimWithVersion(
      'sibling-claim@example.com',
      'usr_sibling_claim_01',
      1,
    )
    const obSib2 = await triggerClaimWithVersion(
      'sibling-claim@example.com',
      'usr_sibling_claim_01',
      1,
    )
    assert.equal(
      (
        await h.request('/api/auth/identra/complete-onboarding', {
          method: 'POST',
          body: { token: obSib1, password: sibPwd },
        })
      ).status,
      200,
    )
    const sib2Res = await h.request('/api/auth/identra/complete-onboarding', {
      method: 'POST',
      body: { token: obSib2, password: sibPwd },
    })
    assert.equal(sib2Res.status, 410)
    assert.equal((await sib2Res.json()).code, 'onboarding_expired')

    // 13d. Retryable Back-Channel Logout (#4) & Security Webhook (#5) on transient D1 error
    const loginFresh = async (sub: string, email: string, sid: string) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion: 1,
      })
      assert.equal((await h.request(cb, { jar })).status, 302)
      return jar
    }

    const bclRetryJar = await loginFresh(
      'usr_bcl_retry_01',
      'bcl-retry@example.com',
      'ses_bcl_retry_01',
    )
    const bclRetryJti = `bcl_retry_${randomBytes(6).toString('hex')}`
    const bclRetryToken = provider.signLogoutToken({
      sub: 'usr_bcl_retry_01',
      sid: 'ses_bcl_retry_01',
      jti: bclRetryJti,
    })
    const sendBcl = () =>
      h.request('/api/auth/identra/backchannel-logout', {
        method: 'POST',
        includeOrigin: false,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: bclRetryToken }).toString(),
      })

    h.setNextBatchFailure(new Error('Simulated transient D1 outage'))
    const bclFailRes = await sendBcl()
    assert.equal(bclFailRes.status, 503)
    assert.equal(bclFailRes.headers.get('cache-control'), 'no-store')
    assert.equal(bclFailRes.headers.get('pragma'), 'no-cache')
    assert.equal(
      await identraPlatform.hasIdentraProcessedEvent(
        h.db,
        `bcl:${bclRetryJti}`,
      ),
      false,
      'Failed logout must not record identra_processed_events',
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: bclRetryJar.header() }),
      }),
      'Session remains active until retry succeeds',
    )

    const bclRetryOk = await sendBcl()
    assert.equal(bclRetryOk.status, 200)
    assert.deepEqual(await bclRetryOk.json(), { ok: true })
    assert.equal(
      await identraPlatform.hasIdentraProcessedEvent(
        h.db,
        `bcl:${bclRetryJti}`,
      ),
      true,
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: bclRetryJar.header() }),
      }),
      null,
      'Redelivered backchannel logout must revoke session',
    )
    const bclThirdRes = await sendBcl()
    assert.equal(bclThirdRes.status, 200)
    assert.deepEqual(await bclThirdRes.json(), {
      ok: true,
      deduplicated: true,
    })

    const whRetryJar = await loginFresh(
      'usr_wh_retry_01',
      'wh-retry@example.com',
      'ses_wh_retry_01',
    )
    const whRetryJti = `evt_wh_retry_${randomBytes(6).toString('hex')}`
    const whRetryPayload = {
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: whRetryJti,
      type: 'user.frozen',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_wh_retry_01',
      securityVersion: 4,
    }
    h.setNextBatchFailure(new Error('Simulated transient D1 webhook failure'))
    const whFailRes = await postWebhook(whRetryPayload)
    assert.equal(whFailRes.status, 503)
    assert.equal(whFailRes.headers.get('cache-control'), 'no-store')
    assert.equal(
      await identraPlatform.hasIdentraProcessedEvent(h.db, `wh:${whRetryJti}`),
      false,
      'Failed webhook must not record identra_processed_events',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_wh_retry_01',
        )
      )?.status,
      'active',
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: whRetryJar.header() }),
      }),
    )

    const whRetryOk = await postWebhook(whRetryPayload)
    assert.equal(whRetryOk.status, 200)
    assert.deepEqual(await whRetryOk.json(), {
      ok: true,
      eventType: 'user.frozen',
    })
    assert.equal(
      await identraPlatform.hasIdentraProcessedEvent(h.db, `wh:${whRetryJti}`),
      true,
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_wh_retry_01',
        )
      )?.status,
      'frozen',
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: whRetryJar.header() }),
      }),
      null,
    )
    const whThirdRes = await postWebhook(whRetryPayload)
    assert.equal(whThirdRes.status, 200)
    assert.deepEqual(await whThirdRes.json(), {
      ok: true,
      deduplicated: true,
      eventType: 'user.frozen',
    })

    // 13e. Preserved sanitized `next` parameter on error redirects (#9)
    const nextDest = '/account/plan?plan=pro#billing'
    const nextJar = new CookieJar()
    const nextStart = await h.request(
      `/api/auth/identra/login?returnTo=${encodeURIComponent(nextDest)}`,
      { jar: nextJar },
    )
    const nextCb = provider.authorize(nextStart.headers.get('location')!, {
      sub: 'usr_next_err_01',
      email: 'next-err@example.com',
      emailVerified: false,
    })
    const nextErrRes = await h.request(nextCb, { jar: nextJar })
    assert.equal(nextErrRes.status, 302)
    assert.equal(
      nextErrRes.headers.get('location'),
      `/signin?identra_error=email_not_verified&next=${encodeURIComponent(nextDest)}`,
    )

    // Initiation error redirect when SSO is disabled preserves sanitized non-default next, drops unsafe next
    await h.enableIdentraSso({ enabled: false })
    const disabledWithNext = await h.request(
      `/api/auth/identra/login?returnTo=${encodeURIComponent(nextDest)}`,
    )
    assert.equal(disabledWithNext.status, 302)
    assert.equal(
      disabledWithNext.headers.get('location'),
      `/signin?identra_error=sso_disabled&next=${encodeURIComponent(nextDest)}`,
    )
    const disabledUnsafeNext = await h.request(
      `/api/auth/identra/login?returnTo=${encodeURIComponent('//evil.example/phish')}`,
    )
    assert.equal(disabledUnsafeNext.status, 302)
    assert.equal(
      disabledUnsafeNext.headers.get('location'),
      '/signin?identra_error=sso_disabled',
    )
    await h.enableIdentraSso({ enabled: true, mode: 'optional' })

    // 13f. Atomic backup code + pending onboarding consumption (#10)
    const atomicPwd = 'AtomicBackupPass!2026'
    const atomicUser = await h.createVerifiedLocalUser({
      email: 'atomic-backup@example.com',
      password: atomicPwd,
      totp: true,
    })
    const atomicToken1 = await triggerClaimWithVersion(
      'atomic-backup@example.com',
      'usr_atomic_backup_01',
      1,
    )
    const tfRowBefore = await identraTotpUtils.getTwoFactorRow(
      h.db,
      atomicUser.userId,
    )
    assert.ok(tfRowBefore)
    const authCtx = await auth.$context
    const prepared = await identraTotpUtils.prepareIdentraClaimBackupCode(
      h.db,
      tfRowBefore,
      authCtx.secretConfig,
      atomicUser.backupCodes[0]!,
    )
    assert.equal(prepared.ok, true)

    // Case 1: Stale backup_codes CAS fails -> pending onboarding token remains unconsumed
    const staleCasResult =
      await identraTotpUtils.consumeIdentraPendingOnboardingWithBackupCode(
        h.db,
        {
          token: atomicToken1,
          issuer: ISSUER_URL,
          subject: 'usr_atomic_backup_01',
          conflictUserId: atomicUser.userId,
          securityVersion: 1,
          backupRowId: prepared.rowId,
          previousBackupCodes: 'stale-mismatch-ciphertext',
          nextBackupCodes: prepared.nextBackupCodes,
        },
      )
    assert.equal(staleCasResult.ok, false)
    assert.equal(
      (
        await h.db
          .prepare(
            'SELECT consumed_at FROM identra_pending_onboarding WHERE token=?',
          )
          .bind(atomicToken1)
          .first<{ consumed_at: string | null }>()
      )?.consumed_at,
      null,
      'Failed backup-code CAS must leave pending onboarding unconsumed',
    )

    // Case 2: Expired/invalidated onboarding fails -> backup code is preserved unchanged and remains usable!
    await h.db
      .prepare(
        'UPDATE identra_pending_onboarding SET expires_at=? WHERE token=?',
      )
      .bind(new Date(Date.now() - 10_000).toISOString(), atomicToken1)
      .run()
    const expiredTokenResult =
      await identraTotpUtils.consumeIdentraPendingOnboardingWithBackupCode(
        h.db,
        {
          token: atomicToken1,
          issuer: ISSUER_URL,
          subject: 'usr_atomic_backup_01',
          conflictUserId: atomicUser.userId,
          securityVersion: 1,
          backupRowId: prepared.rowId,
          previousBackupCodes: prepared.previousBackupCodes,
          nextBackupCodes: prepared.nextBackupCodes,
        },
      )
    assert.equal(expiredTokenResult.ok, false)
    assert.equal(
      (await identraTotpUtils.getTwoFactorRow(h.db, atomicUser.userId))
        ?.backup_codes,
      tfRowBefore.backup_codes,
      'Failed onboarding consumption must preserve recovery code',
    )

    // Verify that exact recovery code still succeeds on a fresh valid onboarding claim
    const atomicToken2 = await triggerClaimWithVersion(
      'atomic-backup@example.com',
      'usr_atomic_backup_01',
      1,
    )
    const okAtomicRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: {
          token: atomicToken2,
          password: atomicPwd,
          secondFactorMethod: 'backup',
          secondFactorCode: atomicUser.backupCodes[0]!,
        },
      },
    )
    assert.equal(okAtomicRes.status, 200)

    // 13g. Avatar streaming timeout & early body cancel (#11)
    let stalledCancelled = false
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(VALID_PNG_BYTES.subarray(0, 8))
      },
      cancel() {
        stalledCancelled = true
      },
    })
    await assert.rejects(
      identraAvatarUtils.fetchAndValidateIdentraAvatar({
        avatarUrl: `${ISSUER_URL}/api/v1/avatars/usr_stalled`,
        issuerUrl: ISSUER_URL,
        allowInsecureRequests: false,
        timeoutMs: 60,
        fetchFn: async () =>
          new Response(stalledStream, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
      }),
      (err: unknown) =>
        err instanceof identraAvatarUtils.IdentraAvatarError &&
        err.statusCode === 502 &&
        /timed out/i.test(err.message),
    )
    assert.equal(
      stalledCancelled,
      true,
      'Stalled avatar stream must be cancelled on deadline timeout',
    )

    const assertEarlyRejectCancels = async (
      responseFactory: (stream: ReadableStream<Uint8Array>) => Response,
      expectedStatus: number,
    ) => {
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>({
        pull() {},
        cancel() {
          cancelled = true
        },
      })
      await assert.rejects(
        identraAvatarUtils.fetchAndValidateIdentraAvatar({
          avatarUrl: `${ISSUER_URL}/api/v1/avatars/usr_early_cancel`,
          issuerUrl: ISSUER_URL,
          allowInsecureRequests: false,
          fetchFn: async () => responseFactory(stream),
        }),
        (err: unknown) =>
          err instanceof identraAvatarUtils.IdentraAvatarError &&
          err.statusCode === expectedStatus,
      )
      assert.equal(
        cancelled,
        true,
        `Early ${expectedStatus} rejection must cancel unread response.body`,
      )
    }

    await assertEarlyRejectCancels(
      (stream) => new Response(stream, { status: 500 }),
      502,
    )
    await assertEarlyRejectCancels(
      (stream) =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
      400,
    )
    await assertEarlyRejectCancels(
      (stream) =>
        new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': String(400 * 1024),
          },
        }),
      400,
    )

    // 13h. Conditional unfreeze CAS in reconcileIdentraRevocations (#12)
    await loginFresh('usr_rec_cas_01', 'rec-cas@example.com', 'ses_rec_cas_01')
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='frozen', last_security_version=2 WHERE issuer=? AND subject='usr_rec_cas_01'",
      )
      .bind(ISSUER_URL)
      .run()

    provider.setRevocationHandler(async () => {
      // Simulate a concurrent security webhook advancing the frozen link before unfreeze writes
      await h.db
        .prepare(
          "UPDATE identra_identity_links SET status='frozen', last_security_version=6 WHERE issuer=? AND subject='usr_rec_cas_01'",
        )
        .bind(ISSUER_URL)
        .run()
      return Response.json({
        checkedAt: new Date().toISOString(),
        subjects: [
          {
            sub: 'usr_rec_cas_01',
            frozen: false,
            deletionRequested: false,
            securityVersion: 5,
            revokedBefore: null,
          },
        ],
        sessions: [],
      })
    })
    const casReport = await reconcileIdentraRevocations(h.db, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      fetch: provider.mockFetch,
    })
    assert.equal(casReport.unfrozenCount, 0)
    const casLinkAfter = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_rec_cas_01',
    )
    assert.equal(casLinkAfter?.status, 'frozen')
    assert.equal(casLinkAfter?.lastSecurityVersion, 6)

    // Direct conditional updateIdentraIdentityLinkStatus rejects stale version and succeeds on match
    assert.equal(
      await identraPlatform.updateIdentraIdentityLinkStatus(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_rec_cas_01',
        status: 'active',
        securityVersion: 7,
        expectedStatus: 'frozen',
        expectedSecurityVersion: 2,
      }),
      false,
    )
    assert.equal(
      await identraPlatform.updateIdentraIdentityLinkStatus(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_rec_cas_01',
        status: 'active',
        securityVersion: 7,
        expectedStatus: 'frozen',
        expectedSecurityVersion: 6,
      }),
      true,
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_rec_cas_01',
        )
      )?.status,
      'active',
    )
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 14. Frontend & Middleware UX Regressions (#13-#15)                         */
/* ========================================================================== */

test('14. Frontend regressions: complete.vue blocks submit while sending code (#13), CloudIdentraConnection shows error + retry (#14), and platform.global.ts + signin.vue separate sso=manual from logged_out=1 (#15)', async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {})
    .constructor as new (
    ...args: string[]
  ) => (...values: unknown[]) => Promise<Record<string, unknown>>

  // 14a. Minor #13: complete.vue canSubmit blocked while sendingClaimCode || sendingSecondCode
  const completeSfc = readFileSync(
    new URL(
      '../apps/cloud/app/pages/auth/identra/complete.vue',
      import.meta.url,
    ),
    'utf8',
  )
  const completeScript = completeSfc
    .split('<script setup lang="ts">')[1]!
    .split('</script>')[0]!
    .replace(/^import[\s\S]*?from ['"][^'"]+['"]\s*$/gm, '')
  const completeJs = ts.transpileModule(completeScript, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText

  const mountComplete = async (infoPayload: Record<string, unknown>) => {
    let resolveSendCode: (() => void) | null = null
    let submitCalls = 0
    let mountCb: (() => void) | null = null

    const deps = {
      ref,
      computed,
      watch,
      onMounted: (fn: () => void) => {
        mountCb = fn
      },
      onBeforeUnmount: () => {},
      isIdentraErrorCode: identraContracts.isIdentraErrorCode,
      normalizeIdentraButtonLabel: identraContracts.normalizeIdentraButtonLabel,
      accountError,
      identraError,
      useI18n: () => ({ t: (key: string) => key }),
      useRoute: () => ({ query: { token: 'ob_send_race_01' } }),
      useSeoMeta: () => {},
      useCloudCodeCooldown: () => ({ remaining: ref(0), start: () => {} }),
      sanitizeIdentraReturnTo: sanitizeClientIdentraReturnTo,
      navigateTo: async () => {},
      $fetch: async (url: string) => {
        if (url.startsWith('/api/auth/identra/onboarding/ob_')) {
          return infoPayload
        }
        if (url === '/api/auth/identra/onboarding/send-code') {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveSendCode = () => resolve({ ok: true })
          })
        }
        if (url === '/api/auth/identra/complete-onboarding') {
          submitCalls += 1
          return { ok: true, redirectTo: '/workspace' }
        }
        throw new Error(`Unexpected fetch ${url}`)
      },
    }

    const exports = new Function(
      ...Object.keys(deps),
      `${completeJs}\nreturn { info, password, emailCode, secondFactorCode, sendingClaimCode, sendingSecondCode, canSubmit, sendOnboardingCode, submit }`,
    )(...Object.values(deps)) as {
      info: { value: unknown }
      password: { value: string }
      emailCode: { value: string }
      secondFactorCode: { value: string }
      sendingClaimCode: { value: boolean }
      sendingSecondCode: { value: boolean }
      canSubmit: { value: boolean }
      sendOnboardingCode: (
        purpose: 'claim_email' | 'email_2fa',
      ) => Promise<void>
      submit: () => Promise<void>
    }

    mountCb!()
    await nextTick()
    await new Promise((r) => setImmediate(r))
    return {
      ...exports,
      resolveSendCode: () => resolveSendCode?.(),
      getSubmitCalls: () => submitCalls,
    }
  }

  // Passwordless claim: canSubmit blocked while sendingClaimCode is true
  const pwlessView = await mountComplete({
    mode: 'claim',
    buttonLabel: 'Uniiem ID',
    externalEmail: 'pwless@example.com',
    externalEmailVerified: true,
    externalName: 'User',
    externalAvatarUrl: null,
    existingEmail: 'pwless@example.com',
    hasPassword: false,
    twoFactorEnabled: false,
    emailTwoFactorEnabled: false,
    preferredTwoFactorMethod: null,
    returnTo: '/workspace',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  })
  pwlessView.emailCode.value = '123456'
  assert.equal(pwlessView.canSubmit.value, true)
  const claimSendPromise = pwlessView.sendOnboardingCode('claim_email')
  assert.equal(pwlessView.sendingClaimCode.value, true)
  assert.equal(pwlessView.canSubmit.value, false)
  await pwlessView.submit()
  assert.equal(
    pwlessView.getSubmitCalls(),
    0,
    'submit() must be blocked while claim_email code is being sent',
  )
  pwlessView.resolveSendCode()
  await claimSendPromise
  assert.equal(pwlessView.sendingClaimCode.value, false)
  assert.equal(pwlessView.canSubmit.value, true)

  // Password + email 2FA claim: canSubmit blocked while sendingSecondCode is true
  const email2faView = await mountComplete({
    mode: 'claim',
    buttonLabel: 'Uniiem ID',
    externalEmail: 'email2fa@example.com',
    externalEmailVerified: true,
    externalName: 'User',
    externalAvatarUrl: null,
    existingEmail: 'email2fa@example.com',
    hasPassword: true,
    twoFactorEnabled: false,
    emailTwoFactorEnabled: true,
    preferredTwoFactorMethod: 'email',
    returnTo: '/workspace',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  })
  email2faView.password.value = 'ValidPass!2026'
  email2faView.secondFactorCode.value = '654321'
  assert.equal(email2faView.canSubmit.value, true)
  const secondSendPromise = email2faView.sendOnboardingCode('email_2fa')
  assert.equal(email2faView.sendingSecondCode.value, true)
  assert.equal(email2faView.canSubmit.value, false)
  await email2faView.submit()
  assert.equal(
    email2faView.getSubmitCalls(),
    0,
    'submit() must be blocked while email_2fa code is being sent',
  )
  email2faView.resolveSendCode()
  await secondSendPromise
  assert.equal(email2faView.sendingSecondCode.value, false)
  assert.equal(email2faView.canSubmit.value, true)

  // 14b. Minor #14: CloudIdentraConnection stays visible on loadError and supports retry
  const connSfc = readFileSync(
    new URL(
      '../apps/cloud/app/components/CloudIdentraConnection.vue',
      import.meta.url,
    ),
    'utf8',
  )
  assert.match(connSfc, /v-if="loadError \|\| \(retrying && !linkStatus\)"/)
  assert.match(connSfc, /@click="retryLoad"/)
  assert.match(connSfc, /\$t\('cloud\.messages\.retry'\)/)
  assert.match(connSfc, /v-else-if="linkStatus"/)

  const connScript = connSfc
    .split('<script setup lang="ts">')[1]!
    .split('</script>')[0]!
    .replace(/^import[\s\S]*?from ['"][^'"]+['"]\s*$/gm, '')
  const connJs = ts.transpileModule(connScript, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText

  const linkStatusRef = ref<Record<string, unknown> | null>(null)
  const loadErrorRef = ref<Error | null>(new Error('Service unavailable'))
  let resolveRefresh: (() => void) | null = null
  let refreshCalls = 0
  const connDeps = {
    ref,
    computed,
    watch,
    onMounted: () => {},
    defineProps: () => ({}),
    normalizeIdentraButtonLabel: identraContracts.normalizeIdentraButtonLabel,
    trimTrailingSlashes,
    accountError,
    identraError,
    useI18n: () => ({ t: (key: string) => key, locale: ref('en') }),
    useRoute: () => ({ query: {} }),
    useToast: () => ({ add: () => {} }),
    usePortalIdentity: () => ref({ id: 42 }),
    useFetch: async () => ({
      data: linkStatusRef,
      error: loadErrorRef,
      refresh: () => {
        refreshCalls += 1
        loadErrorRef.value = null
        return new Promise<void>((resolve) => {
          resolveRefresh = () => {
            linkStatusRef.value = {
              configured: true,
              enabled: true,
              mode: 'optional',
              buttonLabel: 'Uniiem ID',
              linked: false,
              status: null,
              externalEmail: null,
              externalEmailVerified: false,
              externalName: null,
              externalAvatarUrl: null,
              linkedAt: null,
              accountPortalUrl: null,
              canUnlink: false,
              unlinkBlockedReason: null,
              hasLocalPassword: true,
            }
            resolve()
          }
        })
      },
    }),
    refreshNuxtData: async () => {},
    identraLinkHref: (path: string) => path,
    $fetch: async () => ({}),
  }

  const connState = (await new AsyncFunction(
    ...Object.keys(connDeps),
    `${connJs}\nreturn { visible, loadError, retrying, retryLoad, linkStatus }`,
  )(...Object.values(connDeps))) as {
    visible: { value: boolean }
    loadError: { value: Error | null }
    retrying: { value: boolean }
    retryLoad: () => Promise<void>
    linkStatus: { value: Record<string, unknown> | null }
  }

  assert.equal(
    connState.visible.value,
    true,
    'Card must remain visible when loadError is set even with null linkStatus',
  )
  const retryPromise = connState.retryLoad()
  assert.equal(refreshCalls, 1)
  assert.equal(connState.retrying.value, true)
  assert.equal(
    connState.visible.value,
    true,
    'Card must stay visible without flicker while retry refresh is in flight',
  )
  resolveRefresh!()
  await retryPromise
  assert.equal(connState.retrying.value, false)
  assert.equal(connState.visible.value, true)

  // 14c. Minor #15: platform.global.ts redirects / to /signin?sso=manual (not logged_out=1),
  //      and signin.vue suppresses auto-redirect on sso=manual without setting isLoggedOut
  const middlewareSource = readFileSync(
    new URL('../apps/cloud/app/middleware/platform.global.ts', import.meta.url),
    'utf8',
  ).replace(/^import[\s\S]*?from ['"][^'"]+['"]\s*$/gm, '')
  const middlewareJs = ts.transpileModule(middlewareSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText

  let navigatedTarget: unknown = null
  let navigatedOpts: unknown = null
  const middlewareMod: {
    exports: { default?: (to: unknown) => Promise<unknown> }
  } = { exports: {} }
  new Function(
    'exports',
    'defineNuxtRouteMiddleware',
    'purchaseReturnPath',
    'useEntryContext',
    'useState',
    'useCloudRequestURL',
    'useRequestFetch',
    'usePortalIdentity',
    'navigateTo',
    'abortNavigation',
    'createError',
    middlewareJs,
  )(
    middlewareMod.exports,
    (fn: (to: unknown) => Promise<unknown>) => fn,
    purchaseReturnPath,
    () => ref(null),
    () => ref(null),
    () => new URL('https://app.chronoframe.art/'),
    () => async () => ({ authenticated: false, user: null }),
    () => ref(null),
    (target: unknown, opts: unknown) => {
      navigatedTarget = target
      navigatedOpts = opts
      return target
    },
    () => {},
    (e: unknown) => e,
  )
  await middlewareMod.exports.default!({
    path: '/',
    fullPath: '/',
    query: {},
  })
  assert.deepEqual(navigatedTarget, {
    path: '/signin',
    query: { sso: 'manual' },
  })
  assert.deepEqual(navigatedOpts, { redirectCode: 302 })

  const signinSfc = readFileSync(
    new URL('../apps/cloud/app/pages/signin.vue', import.meta.url),
    'utf8',
  )
  const signinScript = signinSfc
    .split('<script setup lang="ts">')[1]!
    .split('</script>')[0]!
    .replace(/^import[\s\S]*?from ['"][^'"]+['"]\s*$/gm, '')
  const signinJs = ts.transpileModule(signinScript, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText

  const evalSignin = async (query: Record<string, string>) => {
    const deps = {
      ref,
      nextTick,
      accountError,
      defaultTwoFactorMethod: (methods: string[], fallback: string | null) =>
        fallback ?? methods[0] ?? null,
      useI18n: () => ({ t: (key: string) => key }),
      useCloudAuthDestination: () => ({
        destination: ref('/workspace'),
        authLink: (path: string) => path,
      }),
      useFetch: async () => ({
        data: ref({
          enabled: true,
          emailEnabled: true,
          identraSso: {
            enabled: true,
            mode: 'primary',
            buttonLabel: 'Uniiem ID',
          },
        }),
      }),
      useSeoMeta: () => {},
      useRoute: () => ({ query }),
      onMounted: () => {},
      useCloudCodeCooldown: () => ({ remaining: ref(0), start: () => {} }),
      useCloudAccount: () => ({ signIn: { passkey: async () => ({}) } }),
      $fetch: async () => ({}),
      navigateTo: async () => {},
    }
    return (await new AsyncFunction(
      ...Object.keys(deps),
      `${signinJs}\nreturn { isLoggedOut, isManualSso, shouldAutoRedirectIdentra, showLocalLogin }`,
    )(...Object.values(deps))) as {
      isLoggedOut: boolean
      isManualSso: boolean
      shouldAutoRedirectIdentra: () => boolean
      showLocalLogin: () => boolean
    }
  }

  const freshVisit = await evalSignin({})
  assert.equal(freshVisit.shouldAutoRedirectIdentra(), true)
  assert.equal(freshVisit.isLoggedOut, false)
  assert.equal(freshVisit.isManualSso, false)

  const manualVisit = await evalSignin({ sso: 'manual' })
  assert.equal(manualVisit.shouldAutoRedirectIdentra(), false)
  assert.equal(manualVisit.isManualSso, true)
  assert.equal(
    manualVisit.isLoggedOut,
    false,
    'sso=manual must suppress auto-redirect without triggering signedOutNotice',
  )

  const loggedOutVisit = await evalSignin({ logged_out: '1' })
  assert.equal(loggedOutVisit.shouldAutoRedirectIdentra(), false)
  assert.equal(loggedOutVisit.isLoggedOut, true)
  assert.equal(loggedOutVisit.isManualSso, false)
})

/* ========================================================================== */
/* 15. Round-2 Security & Concurrency Regressions                             */
/* ========================================================================== */

test('15. Round-2 regressions: subject/SID revocation fences, in-tx unfreeze state transition, conditional UPDATE on expectedExisting, and idempotent onboarding recovery-code completion', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })
    const auth = h.createAuth()
    const nowSec = Math.floor(Date.now() / 1000)

    const loginFresh = async (
      sub: string,
      email: string,
      sid: string,
      securityVersion = 2,
    ) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion,
      })
      const cbRes = await h.request(cb, { jar })
      assert.equal(cbRes.status, 302)
      assert.equal(cbRes.headers.get('location'), '/workspace')
      return jar
    }

    const postWebhook = (payload: Record<string, unknown>) => {
      const signed = provider.signWebhook(payload, WEBHOOK_SECRET_CURRENT)
      return h.request('/api/auth/identra/webhook', {
        method: 'POST',
        includeOrigin: false,
        headers: signed.headers,
        body: signed.rawBody,
      })
    }

    const attemptMint = async (input: {
      userId: number
      subject: string
      identraSid?: string | null
      securityVersion?: number
      initiatedAt?: string | Date | number | null
      authTime?: number | null
    }) => {
      let caught: unknown = null
      let mintedSessionId: number | null = null
      const miniApp = h3.createApp()
      miniApp.use(
        h3.defineEventHandler(async (event) => {
          try {
            const minted = await identraUtils.mintIdentraPlatformSession(
              event,
              h.createAuth(),
              h.db,
              {
                userId: input.userId,
                issuer: ISSUER_URL,
                subject: input.subject,
                identraSid: input.identraSid ?? null,
                securityVersion: input.securityVersion,
                initiatedAt: input.initiatedAt,
                authTime: input.authTime ?? null,
                encryptionSecret: h.storageSecret,
              },
            )
            mintedSessionId = minted.sessionId
            return { ok: true }
          } catch (error) {
            caught = error
            return { ok: false }
          }
        }),
      )
      const response = await h3.toWebHandler(miniApp)(
        new Request(`${PORTAL_ORIGIN}/internal-fence-probe`),
      )
      return { response, caught, mintedSessionId }
    }

    // 15a. Revocation fence on mintIdentraPlatformSession (user.sessions_revoked, absent version=0, session.revoked, BCL)
    await loginFresh(
      'usr_fence_01',
      'fence-01@example.com',
      'ses_fence_init',
      2,
    )
    const fenceUser = await h.db
      .prepare(
        "SELECT id FROM platform_users WHERE email='fence-01@example.com'",
      )
      .first<{ id: number }>()
    assert.ok(fenceUser)

    // user.sessions_revoked v3 keeps link active at v3 while fencing older identity v2
    const srVerRes = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_fence_ver_${randomBytes(6).toString('hex')}`,
      type: 'user.sessions_revoked',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_fence_01',
      securityVersion: 3,
    })
    assert.equal(srVerRes.status, 200)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_fence_01',
        )
      )?.status,
      'active',
    )

    const staleVerMint = await attemptMint({
      userId: fenceUser.id,
      subject: 'usr_fence_01',
      identraSid: 'ses_stale_ver_2',
      securityVersion: 2,
    })
    assert.ok(staleVerMint.caught instanceof identraUtils.IdentraRouteError)
    assert.equal(staleVerMint.caught.statusCode, 403)
    assert.equal(staleVerMint.caught.code, 'account_revoked')
    assert.equal(
      staleVerMint.response.headers
        .getSetCookie()
        .find((c) => c.startsWith('__Host-chronoframe-auth=')),
      undefined,
    )
    assert.equal(
      await h.db
        .prepare('SELECT id FROM platform_auth_sessions WHERE user_id=?')
        .bind(fenceUser.id)
        .first(),
      null,
      'Fenced session row must be cleaned up',
    )

    // Absent securityVersion (defaults to 0): pre-revocation login is fenced, post-revocation login succeeds
    const preRevokeAbsentMint = await attemptMint({
      userId: fenceUser.id,
      subject: 'usr_fence_01',
      identraSid: 'ses_absent_old',
      securityVersion: 0,
      initiatedAt: new Date(Date.now() - 10_000).toISOString(),
    })
    assert.ok(
      preRevokeAbsentMint.caught instanceof identraUtils.IdentraRouteError,
    )
    assert.equal(preRevokeAbsentMint.caught.code, 'account_revoked')

    const postRevokeAbsentMint = await attemptMint({
      userId: fenceUser.id,
      subject: 'usr_fence_01',
      identraSid: 'ses_absent_fresh',
      securityVersion: 0,
      initiatedAt: new Date(Date.now() + 10_000).toISOString(),
    })
    assert.equal(postRevokeAbsentMint.caught, null)
    assert.ok(postRevokeAbsentMint.mintedSessionId)

    // session.revoked & SID-scoped Back-Channel Logout fence specific SIDs even when link stays active & version unchanged
    const sidWhRes = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_fence_sid_${randomBytes(6).toString('hex')}`,
      type: 'session.revoked',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_fence_01',
      sid: 'ses_fenced_by_webhook',
      securityVersion: 3,
    })
    assert.equal(sidWhRes.status, 200)

    const bclSidToken = provider.signLogoutToken({
      sub: 'usr_fence_01',
      sid: 'ses_fenced_by_bcl',
      jti: `bcl_fence_sid_${randomBytes(6).toString('hex')}`,
    })
    const bclSidRes = await h.request('/api/auth/identra/backchannel-logout', {
      method: 'POST',
      includeOrigin: false,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: bclSidToken }).toString(),
    })
    assert.equal(bclSidRes.status, 200)

    for (const fencedSid of ['ses_fenced_by_webhook', 'ses_fenced_by_bcl']) {
      const fencedSidMint = await attemptMint({
        userId: fenceUser.id,
        subject: 'usr_fence_01',
        identraSid: fencedSid,
        securityVersion: 3,
        initiatedAt: new Date(Date.now() + 10_000).toISOString(),
      })
      assert.ok(
        fencedSidMint.caught instanceof identraUtils.IdentraRouteError,
        `Expected ${fencedSid} to be fenced`,
      )
      assert.equal(fencedSidMint.caught.code, 'account_revoked')
    }

    const unfencedSidMint = await attemptMint({
      userId: fenceUser.id,
      subject: 'usr_fence_01',
      identraSid: 'ses_unfenced_ok',
      securityVersion: 3,
      initiatedAt: new Date(Date.now() + 10_000).toISOString(),
    })
    assert.equal(unfencedSidMint.caught, null)
    assert.ok(unfencedSidMint.mintedSessionId)

    // Subject-only Back-Channel Logout sets subject cutoff fence while link stays active & version unchanged
    await loginFresh(
      'usr_fence_sub',
      'fence-sub@example.com',
      'ses_sub_init',
      2,
    )
    const fenceSubUser = await h.db
      .prepare(
        "SELECT id FROM platform_users WHERE email='fence-sub@example.com'",
      )
      .first<{ id: number }>()
    assert.ok(fenceSubUser)

    const bclSubOnlyToken = provider.signLogoutToken({
      sub: 'usr_fence_sub',
      jti: `bcl_fence_sub_${randomBytes(6).toString('hex')}`,
    })
    const bclSubRes = await h.request('/api/auth/identra/backchannel-logout', {
      method: 'POST',
      includeOrigin: false,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: bclSubOnlyToken }).toString(),
    })
    assert.equal(bclSubRes.status, 200)

    const preBclSubMint = await attemptMint({
      userId: fenceSubUser.id,
      subject: 'usr_fence_sub',
      identraSid: 'ses_sub_before_bcl',
      securityVersion: 2,
      initiatedAt: new Date(Date.now() - 5_000).toISOString(),
    })
    assert.ok(preBclSubMint.caught instanceof identraUtils.IdentraRouteError)
    assert.equal(preBclSubMint.caught.code, 'account_revoked')

    const postBclSubMint = await attemptMint({
      userId: fenceSubUser.id,
      subject: 'usr_fence_sub',
      identraSid: 'ses_sub_after_bcl',
      securityVersion: 2,
      initiatedAt: new Date(Date.now() + 5_000).toISOString(),
    })
    assert.equal(postBclSubMint.caught, null)
    assert.ok(postBclSubMint.mintedSessionId)

    // 15b. user.unfrozen decides transition from stored row state inside transaction
    await loginFresh(
      'usr_unfreeze_tx',
      'unfreeze-tx@example.com',
      'ses_unfreeze_init',
      4,
    )

    const runUnfreezeWithConcurrentDbWrite = async (
      concurrentWrite: () => Promise<void>,
      incomingVersion: number,
    ) => {
      let injected = false
      const racedDb = new Proxy(h.db, {
        get(target, prop, receiver) {
          if (prop === 'batch') {
            return async (statements: D1Statement[]) => {
              if (!injected) {
                injected = true
                await concurrentWrite()
              }
              return target.batch(statements)
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const result = await identraWebhookUtils.applyIdentraWebhookResult(
        racedDb,
        ISSUER_URL,
        {
          kind: 'security_event',
          event: {
            iss: ISSUER_URL,
            aud: CLIENT_ID,
            jti: `evt_unfreeze_tx_${randomBytes(6).toString('hex')}`,
            type: 'user.unfrozen',
            iat: nowSec,
            exp: nowSec + 300,
            sub: 'usr_unfreeze_tx',
            securityVersion: incomingVersion,
          },
        },
      )
      assert.equal(result.ok, true)
      assert.equal(injected, true)
    }

    // Case 1: Pre-batch snapshot reads active@4, concurrent freeze writes frozen@5 before batch -> unfreeze@7 transitions to active@7
    await runUnfreezeWithConcurrentDbWrite(async () => {
      await h.db
        .prepare(
          "UPDATE identra_identity_links SET status='frozen', last_security_version=5 WHERE issuer=? AND subject='usr_unfreeze_tx'",
        )
        .bind(ISSUER_URL)
        .run()
    }, 7)
    const afterRace1 = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_unfreeze_tx',
    )
    assert.equal(afterRace1?.status, 'active')
    assert.equal(afterRace1?.lastSecurityVersion, 7)

    // Case 2: Pre-batch snapshot reads frozen@7, concurrent email_changed writes frozen@8 before batch -> unfreeze@9 transitions to active@9
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='frozen', last_security_version=7 WHERE issuer=? AND subject='usr_unfreeze_tx'",
      )
      .bind(ISSUER_URL)
      .run()
    await runUnfreezeWithConcurrentDbWrite(async () => {
      await h.db
        .prepare(
          "UPDATE identra_identity_links SET last_security_version=8 WHERE issuer=? AND subject='usr_unfreeze_tx'",
        )
        .bind(ISSUER_URL)
        .run()
    }, 9)
    const afterRace2 = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_unfreeze_tx',
    )
    assert.equal(afterRace2?.status, 'active')
    assert.equal(afterRace2?.lastSecurityVersion, 9)

    // Case 3: Preserves revoked status (never unrevokes)
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='revoked', last_security_version=9 WHERE issuer=? AND subject='usr_unfreeze_tx'",
      )
      .bind(ISSUER_URL)
      .run()
    await runUnfreezeWithConcurrentDbWrite(async () => {}, 11)
    const afterRace3 = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_unfreeze_tx',
    )
    assert.equal(afterRace3?.status, 'revoked')
    assert.equal(afterRace3?.lastSecurityVersion, 11)

    // Case 4: Equal-version concurrent freeze is preserved (last_security_version < incomingVersion guard)
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='active', last_security_version=11 WHERE issuer=? AND subject='usr_unfreeze_tx'",
      )
      .bind(ISSUER_URL)
      .run()
    await runUnfreezeWithConcurrentDbWrite(async () => {
      await h.db
        .prepare(
          "UPDATE identra_identity_links SET status='frozen', last_security_version=12 WHERE issuer=? AND subject='usr_unfreeze_tx'",
        )
        .bind(ISSUER_URL)
        .run()
    }, 12)
    const afterRace4 = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_unfreeze_tx',
    )
    assert.equal(afterRace4?.status, 'frozen')
    assert.equal(afterRace4?.lastSecurityVersion, 12)

    // 15c. upsertIdentraIdentityLink with expectedExisting object uses conditional UPDATE and never recreates an unlinked row
    const unlinkUser = await h.createVerifiedLocalUser({
      email: 'unlink-cas@example.com',
      password: 'test-example-password-1234',
    })
    await identraPlatform.upsertIdentraIdentityLink(h.db, {
      issuer: ISSUER_URL,
      subject: 'usr_unlink_cas_01',
      userId: unlinkUser.userId,
      status: 'revoked',
      lastSecurityVersion: 3,
      expectedExisting: null,
    })
    // Simulate concurrent unlink in another tab
    await h.db
      .prepare(
        "DELETE FROM identra_identity_links WHERE issuer=? AND subject='usr_unlink_cas_01'",
      )
      .bind(ISSUER_URL)
      .run()

    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_unlink_cas_01',
        userId: unlinkUser.userId,
        status: 'active',
        lastSecurityVersion: 4,
        expectedExisting: { status: 'revoked', lastSecurityVersion: 3 },
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'link_state_changed',
    )
    assert.equal(
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_unlink_cas_01',
      ),
      null,
      'Stale relink with expectedExisting object must NEVER recreate an unlinked row',
    )

    // 15d. Idempotent onboarding completion on concurrent link creation without losing recovery code
    const idempPwd = 'test-example-password-1234'
    const idempUser = await h.createVerifiedLocalUser({
      email: 'idemp-claim@example.com',
      password: idempPwd,
      totp: true,
    })
    const triggerClaimToken = async (
      email: string,
      sub: string,
      securityVersion: number,
    ) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid: `ses_${sub}_${randomBytes(3).toString('hex')}`,
        securityVersion,
      })
      const res = await h.request(cb, { jar })
      assert.equal(res.status, 302)
      return new URL(
        res.headers.get('location')!,
        PORTAL_ORIGIN,
      ).searchParams.get('token')!
    }

    const obIdemp = await triggerClaimToken(
      'idemp-claim@example.com',
      'usr_idemp_claim_01',
      2,
    )
    // Simulate sibling request creating the matching active@2 link right before obIdemp's INSERT
    h.setBeforeInsertLinkOnce(async () => {
      await identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_idemp_claim_01',
        userId: idempUser.userId,
        status: 'active',
        lastSecurityVersion: 2,
        expectedExisting: null,
      })
    })
    const idempJar = new CookieJar()
    const idempRes = await h.request('/api/auth/identra/complete-onboarding', {
      method: 'POST',
      body: {
        token: obIdemp,
        password: idempPwd,
        secondFactorMethod: 'backup',
        secondFactorCode: idempUser.backupCodes[0]!,
      },
      jar: idempJar,
    })
    assert.equal(idempRes.status, 200)
    assert.equal((await idempRes.json()).ok, true)
    const idempSession = await auth.api.getSession({
      headers: new Headers({ cookie: idempJar.header() }),
    })
    assert.equal(
      Number(idempSession?.user.id),
      idempUser.userId,
      'Idempotent completion on matching active link must still mint a usable session',
    )

    // Negative control: if concurrent link is frozen or superseded (> securityVersion), still reject without minting session
    const negPwd = 'test-example-password-1234'
    const negUser = await h.createVerifiedLocalUser({
      email: 'idemp-neg@example.com',
      password: negPwd,
    })
    const obNegFrozen = await triggerClaimToken(
      'idemp-neg@example.com',
      'usr_idemp_neg_frozen',
      2,
    )
    h.setBeforeInsertLinkOnce(async () => {
      await identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_idemp_neg_frozen',
        userId: negUser.userId,
        status: 'frozen',
        lastSecurityVersion: 2,
        expectedExisting: null,
      })
    })
    const negFrozenJar = new CookieJar()
    const negFrozenRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: obNegFrozen, password: negPwd },
        jar: negFrozenJar,
      },
    )
    assert.equal(negFrozenRes.status, 403)
    assert.equal((await negFrozenRes.json()).code, 'account_frozen')
    assert.equal(negFrozenJar.get('__Host-chronoframe-auth'), undefined)

    const negSupUser = await h.createVerifiedLocalUser({
      email: 'idemp-sup@example.com',
      password: negPwd,
    })
    const obNegSup = await triggerClaimToken(
      'idemp-sup@example.com',
      'usr_idemp_neg_sup',
      2,
    )
    h.setBeforeInsertLinkOnce(async () => {
      await identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_idemp_neg_sup',
        userId: negSupUser.userId,
        status: 'active',
        lastSecurityVersion: 5,
        expectedExisting: null,
      })
    })
    const negSupJar = new CookieJar()
    const negSupRes = await h.request('/api/auth/identra/complete-onboarding', {
      method: 'POST',
      body: { token: obNegSup, password: negPwd },
      jar: negSupJar,
    })
    assert.equal(negSupRes.status, 410)
    assert.equal((await negSupRes.json()).code, 'onboarding_expired')
    assert.equal(negSupJar.get('__Host-chronoframe-auth'), undefined)
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 16. Round-3 Concurrency, Onboarding Initiation & Webhook Guard Regressions */
/* ========================================================================== */

test('16. Round-3 regressions: raced onboarding version retry, preserved initiated_at through onboarding, atomic active-link reconciliation, pre-link grant.revoked fence with re-consent, and version-guarded webhook session revocation', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })
    const auth = h.createAuth()
    const nowSec = Math.floor(Date.now() / 1000)
    const testPwd = 'test-example-password-1234'

    const postWebhook = (payload: Record<string, unknown>) => {
      const signed = provider.signWebhook(payload, WEBHOOK_SECRET_CURRENT)
      return h.request('/api/auth/identra/webhook', {
        method: 'POST',
        includeOrigin: false,
        headers: signed.headers,
        body: signed.rawBody,
      })
    }

    // 16a. Raced link_state_changed with lower stored securityVersion retries conditional update and persists newer version
    const upgradeUser = await h.createVerifiedLocalUser({
      email: 'r3-upgrade@example.com',
      password: testPwd,
    })
    const upgradeJar = new CookieJar()
    const upgradeStart = await h.request('/api/auth/identra/login', {
      jar: upgradeJar,
    })
    const upgradeCb = provider.authorize(
      upgradeStart.headers.get('location')!,
      {
        sub: 'usr_r3_upgrade_01',
        email: 'r3-upgrade@example.com',
        emailVerified: true,
        sid: 'ses_r3_upgrade_01',
        securityVersion: 4,
      },
    )
    const upgradeCbRes = await h.request(upgradeCb, { jar: upgradeJar })
    assert.equal(upgradeCbRes.status, 302)
    const obUpgrade = new URL(
      upgradeCbRes.headers.get('location')!,
      PORTAL_ORIGIN,
    ).searchParams.get('token')!

    h.setBeforeInsertLinkOnce(async () => {
      await identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_r3_upgrade_01',
        userId: upgradeUser.userId,
        status: 'active',
        lastSecurityVersion: 2,
        expectedExisting: null,
      })
    })
    const upgradeCompleteJar = new CookieJar()
    const upgradeCompleteRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: obUpgrade, password: testPwd },
        jar: upgradeCompleteJar,
      },
    )
    assert.equal(upgradeCompleteRes.status, 200)
    assert.equal((await upgradeCompleteRes.json()).ok, true)
    const upgradedLink = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_r3_upgrade_01',
    )
    assert.equal(upgradedLink?.status, 'active')
    assert.equal(
      upgradedLink?.lastSecurityVersion,
      4,
      'Raced higher-version onboarding must persist its newer securityVersion on retry',
    )
    assert.equal(
      Number(
        (
          await auth.api.getSession({
            headers: new Headers({ cookie: upgradeCompleteJar.header() }),
          })
        )?.user.id,
      ),
      upgradeUser.userId,
    )

    // 16b. Original tx.createdAt persisted as initiated_at on identra_pending_onboarding and enforced for versionless (0) claims
    await h.createVerifiedLocalUser({
      email: 'r3-init@example.com',
      password: testPwd,
    })
    const initJar = new CookieJar()
    const initStart = await h.request('/api/auth/identra/login', {
      jar: initJar,
    })
    const initAuthUrl = initStart.headers.get('location')!
    const initState = new URL(initAuthUrl).searchParams.get('state')!
    const olderInitiatedAtIso = new Date(Date.now() - 60_000).toISOString()
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(olderInitiatedAtIso, initState)
      .run()

    // Revoke before onboarding row is created
    const preOnboardingRevoke = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_r3_init_${randomBytes(6).toString('hex')}`,
      type: 'user.sessions_revoked',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_r3_init_01',
      securityVersion: 3,
    })
    assert.equal(preOnboardingRevoke.status, 200)

    const initCb = provider.authorize(initAuthUrl, {
      sub: 'usr_r3_init_01',
      email: 'r3-init@example.com',
      emailVerified: true,
      sid: 'ses_r3_init_01',
      securityVersion: 0,
    })
    const initCbRes = await h.request(initCb, { jar: initJar })
    assert.equal(initCbRes.status, 302)
    const obInit = new URL(
      initCbRes.headers.get('location')!,
      PORTAL_ORIGIN,
    ).searchParams.get('token')!
    const obInitRow = await h.db
      .prepare(
        'SELECT initiated_at, created_at FROM identra_pending_onboarding WHERE token=?',
      )
      .bind(obInit)
      .first<{ initiated_at: string | null; created_at: string }>()
    assert.equal(obInitRow?.initiated_at, olderInitiatedAtIso)
    assert.ok(
      Date.parse(obInitRow!.created_at) > Date.parse(olderInitiatedAtIso),
    )

    const initCompleteJar = new CookieJar()
    const initCompleteRes = await h.request(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body: { token: obInit, password: testPwd },
        jar: initCompleteJar,
      },
    )
    assert.equal(initCompleteRes.status, 403)
    assert.equal((await initCompleteRes.json()).code, 'account_revoked')
    assert.equal(initCompleteJar.get('__Host-chronoframe-auth'), undefined)

    // 16c. Active-link reconciliation decides transition from stored status & version (recovers concurrent freeze, preserves revoked & equal/newer freeze)
    const recJar = new CookieJar()
    const recStart = await h.request('/api/auth/identra/login', { jar: recJar })
    const recCb = provider.authorize(recStart.headers.get('location')!, {
      sub: 'usr_r3_rec_01',
      email: 'r3-rec@example.com',
      emailVerified: true,
      sid: 'ses_r3_rec_01',
      securityVersion: 1,
    })
    assert.equal(
      (await h.request(recCb, { jar: recJar })).headers.get('location'),
      '/workspace',
    )

    provider.setRevocationHandler(async () => {
      // Simulate concurrent freeze@2 landing after reconcile snapshotted active@1
      await h.db
        .prepare(
          "UPDATE identra_identity_links SET status='frozen', last_security_version=2 WHERE issuer=? AND subject='usr_r3_rec_01'",
        )
        .bind(ISSUER_URL)
        .run()
      return Response.json({
        checkedAt: new Date().toISOString(),
        subjects: [
          {
            sub: 'usr_r3_rec_01',
            frozen: false,
            deletionRequested: false,
            securityVersion: 3,
            revokedBefore: null,
          },
        ],
        sessions: [],
      })
    })
    const recReport = await reconcileIdentraRevocations(h.db, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      fetch: provider.mockFetch,
    })
    assert.equal(recReport.unfrozenCount, 1)
    const recLinkAfter = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_r3_rec_01',
    )
    assert.equal(recLinkAfter?.status, 'active')
    assert.equal(recLinkAfter?.lastSecurityVersion, 3)

    // Revoked link must stay revoked; equal-version freeze must stay frozen
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='revoked', last_security_version=3 WHERE issuer=? AND subject='usr_r3_rec_01'",
      )
      .bind(ISSUER_URL)
      .run()
    const revokedReconcile =
      await identraPlatform.reconcileActiveIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_r3_rec_01',
        securityVersion: 5,
      })
    assert.equal(revokedReconcile.unfrozen, false)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_r3_rec_01',
        )
      )?.status,
      'revoked',
    )

    await h.db
      .prepare(
        "UPDATE identra_identity_links SET status='frozen', last_security_version=5 WHERE issuer=? AND subject='usr_r3_rec_01'",
      )
      .bind(ISSUER_URL)
      .run()
    const equalFreezeReconcile =
      await identraPlatform.reconcileActiveIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_r3_rec_01',
        securityVersion: 5,
      })
    assert.equal(equalFreezeReconcile.updated, false)
    assert.equal(equalFreezeReconcile.unfrozen, false)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_r3_rec_01',
        )
      )?.status,
      'frozen',
    )

    // 16d. Pre-link grant.revoked fence blocks pre-revocation callback, while allowing post-revocation re-consent even with older authTime
    const preGrantJar = new CookieJar()
    const preGrantStart = await h.request('/api/auth/identra/login', {
      jar: preGrantJar,
    })
    const preGrantAuthUrl = preGrantStart.headers.get('location')!
    const preGrantState = new URL(preGrantAuthUrl).searchParams.get('state')!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(new Date(Date.now() - 10_000).toISOString(), preGrantState)
      .run()

    // grant.revoked arrives BEFORE any identra_identity_links row exists for usr_r3_grant_01
    const preLinkGrantRes = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_r3_grant_${randomBytes(6).toString('hex')}`,
      type: 'grant.revoked',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_r3_grant_01',
      securityVersion: 2,
    })
    assert.equal(preLinkGrantRes.status, 200)

    const preGrantCb = provider.authorize(preGrantAuthUrl, {
      sub: 'usr_r3_grant_01',
      email: 'r3-grant@example.com',
      emailVerified: true,
      sid: 'ses_r3_grant_old',
      securityVersion: 2,
    })
    const preGrantCbRes = await h.request(preGrantCb, { jar: preGrantJar })
    assert.equal(preGrantCbRes.status, 302)
    assert.equal(
      preGrantCbRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(preGrantJar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_r3_grant_01',
      ),
      null,
      'Pre-revocation callback must not leave an active link behind',
    )

    // Legitimate re-consent initiated AFTER grant.revoked succeeds even when IdP reuses an older authTime
    const reconsentJar = new CookieJar()
    const reconsentStart = await h.request('/api/auth/identra/login', {
      jar: reconsentJar,
    })
    const reconsentAuthUrl = reconsentStart.headers.get('location')!
    const reconsentState = new URL(reconsentAuthUrl).searchParams.get('state')!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(new Date(Date.now() + 5_000).toISOString(), reconsentState)
      .run()
    const reconsentCb = provider.authorize(reconsentAuthUrl, {
      sub: 'usr_r3_grant_01',
      email: 'r3-grant@example.com',
      emailVerified: true,
      sid: 'ses_r3_grant_reconsent',
      authTime: nowSec - 3600,
      securityVersion: 2,
    })
    const reconsentCbRes = await h.request(reconsentCb, { jar: reconsentJar })
    assert.equal(reconsentCbRes.status, 302)
    assert.equal(reconsentCbRes.headers.get('location'), '/workspace')
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: reconsentJar.header() }),
      }),
      'Post-revocation re-consent with reused older authTime must succeed',
    )

    // 16e. Version-guarded webhook session revocation: stale event preserves newer sessions, revokes older & unversioned
    const loginVersioned = async (sid: string, securityVersion: number) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub: 'usr_r3_stale_sess',
        email: 'r3-stale-sess@example.com',
        emailVerified: true,
        sid,
        securityVersion,
      })
      const r = await h.request(cb, { jar })
      assert.equal(r.status, 302)
      assert.equal(r.headers.get('location'), '/workspace')
      return jar
    }

    const jarV4 = await loginVersioned('ses_r3_v4', 4)
    const jarV0 = await loginVersioned('ses_r3_v0', 0)
    const jarV6 = await loginVersioned('ses_r3_v6', 6)
    await h.db
      .prepare(
        "UPDATE identra_session_meta SET security_version=0 WHERE identra_sid='ses_r3_v0'",
      )
      .run()
    // Reset link version to 4 so pre-batch ordering accepts v5, then simulate concurrent v6 before batch commits
    await h.db
      .prepare(
        "UPDATE identra_identity_links SET last_security_version=4 WHERE issuer=? AND subject='usr_r3_stale_sess'",
      )
      .bind(ISSUER_URL)
      .run()

    let racedToV6 = false
    const staleSessDb = new Proxy(h.db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (statements: D1Statement[]) => {
            if (!racedToV6) {
              racedToV6 = true
              await target
                .prepare(
                  "UPDATE identra_identity_links SET last_security_version=6 WHERE issuer=? AND subject='usr_r3_stale_sess'",
                )
                .bind(ISSUER_URL)
                .run()
            }
            return target.batch(statements)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    const staleSrRes = await identraWebhookUtils.applyIdentraWebhookResult(
      staleSessDb,
      ISSUER_URL,
      {
        kind: 'security_event',
        event: {
          iss: ISSUER_URL,
          aud: CLIENT_ID,
          jti: `evt_r3_stale_v5_${randomBytes(6).toString('hex')}`,
          type: 'user.sessions_revoked',
          iat: nowSec,
          exp: nowSec + 300,
          sub: 'usr_r3_stale_sess',
          securityVersion: 5,
        },
      },
    )
    assert.equal(staleSrRes.ok, true)
    assert.equal(racedToV6, true)
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarV6.header() }),
      }),
      'Stale v5 sessions_revoked must NOT delete newer v6 session',
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarV4.header() }),
      }),
      null,
      'Older v4 session must be revoked by raced stale v5 event',
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarV0.header() }),
      }),
      null,
      'Unversioned v0 session must be revoked by raced stale v5 event',
    )
    const racedFence = await identraPlatform.getIdentraRevocationFence(
      h.db,
      ISSUER_URL,
      'usr_r3_stale_sess',
    )
    assert.equal(
      racedFence.minSecurityVersion,
      5,
      'Raced stale v5 event must still persist monotonic subject version fence at 5',
    )

    // 16f. Direct ignore_stale branch (stored link already active@6 via email_changed) revokes v4/v0 & writes fence@5 without re-freezing
    const loginIgnoreStale = async (sid: string, securityVersion: number) => {
      const jar = new CookieJar()
      const s = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(s.headers.get('location')!, {
        sub: 'usr_r4_ignore_stale',
        email: 'r4-ignore-stale@example.com',
        emailVerified: true,
        sid,
        securityVersion,
      })
      const r = await h.request(cb, { jar })
      assert.equal(r.status, 302)
      assert.equal(r.headers.get('location'), '/workspace')
      return jar
    }
    const jarIgnV4 = await loginIgnoreStale('ses_r4_ign_v4', 4)
    const jarIgnV0 = await loginIgnoreStale('ses_r4_ign_v0', 0)
    const jarIgnV6 = await loginIgnoreStale('ses_r4_ign_v6', 6)
    await h.db
      .prepare(
        "UPDATE identra_session_meta SET security_version=0 WHERE identra_sid='ses_r4_ign_v0'",
      )
      .run()
    // Deliver stale user.frozen at v5 while link is already active at v6
    const staleFrozenRes = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_r4_ign_frozen_v5_${randomBytes(6).toString('hex')}`,
      type: 'user.frozen',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_r4_ignore_stale',
      securityVersion: 5,
    })
    assert.equal(staleFrozenRes.status, 200)
    assert.deepEqual(await staleFrozenRes.json(), {
      ok: true,
      ignoredStale: true,
      eventType: 'user.frozen',
    })
    const ignLinkAfter = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_r4_ignore_stale',
    )
    assert.equal(
      ignLinkAfter?.status,
      'active',
      'Stale user.frozen must NOT overwrite newer active status',
    )
    assert.equal(ignLinkAfter?.lastSecurityVersion, 6)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarIgnV4.header() }),
      }),
      null,
      'ignore_stale user.frozen@5 must still revoke older v4 session',
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarIgnV0.header() }),
      }),
      null,
      'ignore_stale user.frozen@5 must still revoke unversioned v0 session',
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: jarIgnV6.header() }),
      }),
      'ignore_stale user.frozen@5 must preserve newer v6 session',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraRevocationFence(
          h.db,
          ISSUER_URL,
          'usr_r4_ignore_stale',
        )
      ).minSecurityVersion,
      5,
    )

    // 16g. SQL-guarded grantFenceInitiatedAt in upsertIdentraIdentityLink prevents stale callback from revoking a newer post-grant link
    const grantRaceUser = await h.createVerifiedLocalUser({
      email: 'r4-grant-race@example.com',
      password: testPwd,
    })
    const grantFenceNowIso = new Date().toISOString()
    const grantRaceWh = await postWebhook({
      iss: ISSUER_URL,
      aud: CLIENT_ID,
      jti: `evt_r4_grant_sql_${randomBytes(6).toString('hex')}`,
      type: 'grant.revoked',
      iat: nowSec,
      exp: nowSec + 300,
      sub: 'usr_r4_grant_race',
      securityVersion: 2,
    })
    assert.equal(grantRaceWh.status, 200)

    // Pre-grant initiation time is rejected atomically inside SQL INSERT (expectedExisting: null)
    await assert.rejects(
      identraPlatform.upsertIdentraIdentityLink(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_r4_grant_race',
        userId: grantRaceUser.userId,
        status: 'active',
        lastSecurityVersion: 2,
        expectedExisting: null,
        grantFenceInitiatedAt: new Date(
          Date.parse(grantFenceNowIso) - 10_000,
        ).toISOString(),
      }),
      (err: unknown) =>
        err instanceof identraPlatform.IdentraSsoConfigError &&
        err.code === 'account_revoked',
    )
    assert.equal(
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_r4_grant_race',
      ),
      null,
    )

    // Start stale link auth A (initiated before grant.revoked) and fresh link auth B (initiated after grant.revoked)
    const linkStartA = await h.request('/api/auth/identra/link', {
      jar: grantRaceUser.jar,
    })
    const authUrlA = linkStartA.headers.get('location')!
    const stateA = new URL(authUrlA).searchParams.get('state')!
    const txCookieA = grantRaceUser.jar.get(
      identraUtils.IDENTRA_TX_BINDING_COOKIE,
    )!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(
        new Date(Date.parse(grantFenceNowIso) - 10_000).toISOString(),
        stateA,
      )
      .run()

    const linkStartB = await h.request('/api/auth/identra/link', {
      jar: grantRaceUser.jar,
    })
    const authUrlB = linkStartB.headers.get('location')!
    const stateB = new URL(authUrlB).searchParams.get('state')!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(
        new Date(Date.parse(grantFenceNowIso) + 5_000).toISOString(),
        stateB,
      )
      .run()

    // Post-grant authorization B links cleanly and sets active link
    const cbB = provider.authorize(authUrlB, {
      sub: 'usr_r4_grant_race',
      email: 'r4-grant-race@example.com',
      emailVerified: true,
      sid: 'ses_r4_grant_b',
      securityVersion: 2,
    })
    const cbResB = await h.request(cbB, { jar: grantRaceUser.jar })
    assert.equal(cbResB.status, 302)
    assert.equal(
      cbResB.headers.get('location'),
      '/account?identra=linked#security',
    )

    // Stale pre-grant callback A runs afterward: rejected with account_revoked AND leaves B's active link untouched!
    const jarA = grantRaceUser.jar.clone()
    jarA.set(identraUtils.IDENTRA_TX_BINDING_COOKIE, txCookieA)
    const cbA = provider.authorize(authUrlA, {
      sub: 'usr_r4_grant_race',
      email: 'r4-grant-race@example.com',
      emailVerified: true,
      sid: 'ses_r4_grant_a',
      securityVersion: 2,
    })
    const cbResA = await h.request(cbA, { jar: jarA })
    assert.equal(cbResA.status, 302)
    assert.equal(
      cbResA.headers.get('location'),
      '/account?identra_error=account_revoked#security',
    )
    const finalGrantRaceLink =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_r4_grant_race',
      )
    assert.equal(
      finalGrantRaceLink?.status,
      'active',
      'Stale pre-grant callback must NEVER revoke a link written by a later post-grant authorization',
    )
  } finally {
    await h.dispose()
  }
})

/* ========================================================================== */
/* 17. Cloudflare Workers (`workerd`) Strict-`this` Fetch Regression Tests    */
/* ========================================================================== */

test('17. Cloudflare Workers strict-this fetch never triggers Illegal invocation in discovery probe, IdentraClient, or avatar fetch', async () => {
  const provider = createMockIdentraProvider()
  provider.setAvatarHandler(
    () =>
      new Response(VALID_PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  )

  let strictCalls = 0
  function strictFetch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError('Illegal invocation')
    }
    strictCalls += 1
    return provider.mockFetch(input, init)
  }
  const workerdStrictFetch = strictFetch as typeof globalThis.fetch

  // 17a. Passing a strict-this custom fetch directly to testIdentraSsoConnection
  const probeWithCustomStrict = await testIdentraSsoConnection(
    {
      issuerUrl: ISSUER_URL,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    },
    { fetch: workerdStrictFetch },
  )
  assert.equal(probeWithCustomStrict.ok, true)
  assert.equal(probeWithCustomStrict.issuer, ISSUER_URL)
  assert.equal(probeWithCustomStrict.es256KeyCount, 1)
  assert.ok(strictCalls >= 2)

  // 17b. Passing a strict-this fetch to fetchAndValidateIdentraAvatar (must not call options.fetchFn)
  const callsBeforeAvatar = strictCalls
  const avatarDataUri = await identraAvatarUtils.fetchAndValidateIdentraAvatar({
    avatarUrl: `${ISSUER_URL}/api/v1/avatars/usr_strict_workerd`,
    issuerUrl: ISSUER_URL,
    allowInsecureRequests: false,
    fetchFn: workerdStrictFetch,
  })
  assert.match(avatarDataUri, /^data:image\/png;base64,/)
  assert.equal(strictCalls, callsBeforeAvatar + 1)

  // 17c. Passing a strict-this fetch to getIdentraClient (fetchOverride & test override)
  const strictRuntime: identraPlatform.IdentraSsoRuntimeConfig = {
    enabled: true,
    mode: 'optional',
    issuerUrl: ISSUER_URL,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    webhookSecret: WEBHOOK_SECRET_CURRENT,
    webhookSecrets: [WEBHOOK_SECRET_CURRENT],
    buttonLabel: 'Uniiem ID',
    revision: 1,
    updatedAt: null,
    updatedBy: 1,
    isRuntimeConfigured: true,
  }
  const overrideClient = await getIdentraClient(strictRuntime, {
    portalOrigin: PORTAL_ORIGIN,
    fetchOverride: workerdStrictFetch,
  })
  const discoveredViaOverride = await overrideClient.discover({
    forceRefresh: true,
  })
  assert.equal(discoveredViaOverride.issuer, ISSUER_URL)

  // 17d. Passing unbound globalThis.fetch or omitting fetch when globalThis.fetch enforces workerd receiver rules
  const originalGlobalFetch = globalThis.fetch
  try {
    setIdentraFetchForTest(null)
    clearIdentraClientCacheForTest()
    globalThis.fetch = workerdStrictFetch

    const probeWithGlobalFetch = await testIdentraSsoConnection(
      {
        issuerUrl: ISSUER_URL,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      },
      { fetch: globalThis.fetch },
    )
    assert.equal(probeWithGlobalFetch.ok, true)
    assert.equal(probeWithGlobalFetch.es256KeyCount, 1)

    const probeWithOmittedFetch = await testIdentraSsoConnection({
      issuerUrl: ISSUER_URL,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    assert.equal(probeWithOmittedFetch.ok, true)
    assert.equal(probeWithOmittedFetch.es256KeyCount, 1)

    const avatarWithGlobalFetch =
      await identraAvatarUtils.fetchAndValidateIdentraAvatar({
        avatarUrl: `${ISSUER_URL}/api/v1/avatars/usr_strict_global`,
        issuerUrl: ISSUER_URL,
        allowInsecureRequests: false,
        fetchFn: globalThis.fetch,
      })
    assert.match(avatarWithGlobalFetch, /^data:image\/png;base64,/)

    const avatarWithDefaultFetch =
      await identraAvatarUtils.fetchAndValidateIdentraAvatar({
        avatarUrl: `${ISSUER_URL}/api/v1/avatars/usr_strict_default`,
        issuerUrl: ISSUER_URL,
        allowInsecureRequests: false,
      })
    assert.match(avatarWithDefaultFetch, /^data:image\/png;base64,/)

    const globalClient = await getIdentraClient(strictRuntime, {
      portalOrigin: PORTAL_ORIGIN,
    })
    const discoveredViaGlobal = await globalClient.discover({
      forceRefresh: true,
    })
    assert.equal(discoveredViaGlobal.issuer, ISSUER_URL)

    // 17e. Cloudflare Service Binding `IDENTRA.fetch` preserves its binding `this` receiver
    let bindingCalls = 0
    const strictBinding = {
      fetch(this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        if (this !== strictBinding) {
          throw new TypeError('Illegal invocation')
        }
        bindingCalls += 1
        return provider.mockFetch(input, init)
      },
    }
    const bindingClient = await getIdentraClient(strictRuntime, {
      portalOrigin: PORTAL_ORIGIN,
      cfEnv: { IDENTRA: strictBinding },
    })
    const discoveredViaBinding = await bindingClient.discover({
      forceRefresh: true,
    })
    assert.equal(discoveredViaBinding.issuer, ISSUER_URL)
    assert.ok(bindingCalls >= 1)
  } finally {
    globalThis.fetch = originalGlobalFetch
    setIdentraFetchForTest(null)
    clearIdentraClientCacheForTest()
  }
})

/* ========================================================================== */
/* 18. Provider-Verified Healing of Legacy grant.revoked-Stuck Links          */
/*     (Reconciliation + Re-Consent Callback, Freeze/Delete Isolation & URI   */
/*     Escaping)                                                              */
/* ========================================================================== */

test('18. Provider-verified reconciliation and callback heal legacy grant.revoked-stuck links without unrevoking deleted or frozen subjects', async () => {
  const h = await createCloudIdentraHarness()
  const provider = createMockIdentraProvider()
  try {
    setIdentraFetchForTest(provider.mockFetch)
    await h.enableIdentraSso({ mode: 'optional' })
    const auth = createAccountAuth(
      h.db as unknown as Parameters<typeof createAccountAuth>[0],
      {
        portalOrigin: PORTAL_ORIGIN,
        secret: h.runtimeConfig.platform.secret,
        emailFrom: h.runtimeConfig.platform.emailFrom,
      },
      h.emailBinding,
    )

    const loginSub = async (
      sub: string,
      email: string,
      sid: string,
      securityVersion = 1,
    ) => {
      const jar = new CookieJar()
      const start = await h.request('/api/auth/identra/login', { jar })
      const cb = provider.authorize(start.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion,
      })
      const cbRes = await h.request(cb, { jar })
      assert.equal(cbRes.status, 302)
      assert.equal(cbRes.headers.get('location'), '/workspace')
      return jar
    }

    // Seed subjects across all legacy stuck-link scenarios
    await loginSub(
      'usr_heal_grant_with_ver',
      'heal-grant-ver@example.com',
      'ses_h1',
      2,
    )
    await loginSub('usr_heal_deleted_only', 'heal-del@example.com', 'ses_h2', 1)
    await loginSub(
      'usr_heal_grant_then_deleted',
      'heal-both@example.com',
      'ses_h3',
      1,
    )
    await loginSub(
      'usr_heal_still_frozen',
      'heal-frozen@example.com',
      'ses_h4',
      4,
    )
    await loginSub(
      'usr_heal_unfrozen_same_ver',
      'heal-unfrozen@example.com',
      'ses_h5',
      5,
    )
    await loginSub('usr_heal_del_req', 'heal-delreq@example.com', 'ses_h5b', 2)
    await loginSub('usr_heal_cas_del', 'heal-cas-del@example.com', 'ses_h5c', 2)
    await loginSub(
      'usr_heal_cb_active',
      'heal-cb-active@example.com',
      'ses_h6',
      2,
    )
    await loginSub(
      'usr_heal_cb_frozen',
      'heal-cb-frozen@example.com',
      'ses_h7',
      3,
    )
    await loginSub(
      'usr_heal_cb_deleted',
      'heal-cb-deleted@example.com',
      'ses_h8',
      2,
    )
    await loginSub(
      'usr_heal_cb_delreq',
      'heal-cb-delreq@example.com',
      'ses_h9',
      2,
    )
    await loginSub('usr_heal_cb_503', 'heal-cb-503@example.com', 'ses_h10', 2)
    await loginSub(
      'usr_heal_cb_cas_del',
      'heal-cb-cas-del@example.com',
      'ses_h11',
      2,
    )
    await loginSub(
      'usr_heal_cb_race_grant',
      'heal-cb-race-grant@example.com',
      'ses_h12',
      2,
    )

    const nowMs = Date.now()
    const tDelOther = new Date(nowMs - 300_000).toISOString()
    const tGrant = new Date(nowMs - 180_000).toISOString()
    const tVerFence = new Date(nowMs - 120_000).toISOString()
    const tDelBoth = new Date(nowMs - 60_000).toISOString()

    // 18a. User B (`usr_heal_deleted_only`) has a permanent `user.deleted` at tDelOther (no fence:grant).
    await identraWebhookUtils.applyIdentraWebhookResult(
      h.db,
      ISSUER_URL,
      {
        kind: 'security_event',
        event: {
          iss: ISSUER_URL,
          aud: CLIENT_ID,
          jti: `evt_heal_del_only_${randomBytes(6).toString('hex')}`,
          type: 'user.deleted',
          iat: Math.floor(Date.parse(tDelOther) / 1000),
          exp: Math.floor(Date.parse(tDelOther) / 1000) + 300,
          sub: 'usr_heal_deleted_only',
          securityVersion: 3,
        },
      },
      tDelOther,
    )

    // User A (`usr_heal_grant_with_ver`) had legacy grant.revoked -> status='revoked' AND a later
    // `fence:sub_ver` from `user.sessions_revoked` at tVerFence >= tDelOther. User B's deletion must
    // NOT block healing User A!
    await h.db.batch([
      identraPlatform.prepareIdentraGrantRevocationFence(
        h.db,
        ISSUER_URL,
        'usr_heal_grant_with_ver',
        tGrant,
      ),
      identraPlatform.prepareIdentraSubjectVersionFence(
        h.db,
        ISSUER_URL,
        'usr_heal_grant_with_ver',
        2,
        tVerFence,
      ),
      h.db
        .prepare(
          "UPDATE identra_identity_links SET status='revoked', updated_at=? WHERE issuer=? AND subject=?",
        )
        .bind(tGrant, ISSUER_URL, 'usr_heal_grant_with_ver'),
    ])

    // User C (`usr_heal_grant_then_deleted`) had legacy grant.revoked THEN user.deleted.
    await h.db.batch([
      identraPlatform.prepareIdentraGrantRevocationFence(
        h.db,
        ISSUER_URL,
        'usr_heal_grant_then_deleted',
        tGrant,
      ),
      h.db
        .prepare(
          "UPDATE identra_identity_links SET status='revoked', updated_at=? WHERE issuer=? AND subject=?",
        )
        .bind(tGrant, ISSUER_URL, 'usr_heal_grant_then_deleted'),
    ])
    await identraWebhookUtils.applyIdentraWebhookResult(
      h.db,
      ISSUER_URL,
      {
        kind: 'security_event',
        event: {
          iss: ISSUER_URL,
          aud: CLIENT_ID,
          jti: `evt_heal_del_both_${randomBytes(6).toString('hex')}`,
          type: 'user.deleted',
          iat: Math.floor(Date.parse(tDelBoth) / 1000),
          exp: Math.floor(Date.parse(tDelBoth) / 1000) + 300,
          sub: 'usr_heal_grant_then_deleted',
          securityVersion: 4,
        },
      },
      tDelBoth,
    )

    // User D (`usr_heal_still_frozen`): frozen at v4, then legacy grant.revoked overwrote to revoked.
    // User E (`usr_heal_unfrozen_same_ver`): unfrozen at v5 while revoked (stored version = 5).
    // User F (`usr_heal_del_req`): deletionRequested=true with fence:grant -> must stay revoked!
    // User G (`usr_heal_cas_del`): concurrent user.deleted at v3 during reconcile -> CAS must fail closed!
    for (const sub of [
      'usr_heal_still_frozen',
      'usr_heal_unfrozen_same_ver',
      'usr_heal_del_req',
      'usr_heal_cas_del',
    ]) {
      await h.db.batch([
        identraPlatform.prepareIdentraGrantRevocationFence(
          h.db,
          ISSUER_URL,
          sub,
          tGrant,
        ),
        h.db
          .prepare(
            "UPDATE identra_identity_links SET status='revoked', updated_at=? WHERE issuer=? AND subject=?",
          )
          .bind(tGrant, ISSUER_URL, sub),
      ])
    }

    // 18b. Run reconciliation with authoritative Identra revocation state:
    // - deleted users are omitted from `subjects` (Identra cascades session_client_grants on delete)
    // - `usr_heal_grant_with_ver` is active at v2 with `revokedBefore: tGrant` (matching Identra allRevoked)
    // - `usr_heal_still_frozen` is still frozen at v4
    // - `usr_heal_unfrozen_same_ver` is active (unfrozen) at equal stored version v5
    // - `usr_heal_del_req` has `deletionRequested: true` (must stay revoked, never frozen/active)
    // - `usr_heal_cas_del` gets a concurrent `user.deleted` at v3 mid-flight (exact CAS must block heal)
    let lastReconcileBody: Record<string, unknown> | null = null
    provider.setRevocationHandler(async (body) => {
      lastReconcileBody = body
      const requested = new Set(
        Array.isArray(body.subjects) ? (body.subjects as string[]) : [],
      )
      const subjects: Array<Record<string, unknown>> = []
      if (requested.has('usr_heal_grant_with_ver')) {
        subjects.push({
          sub: 'usr_heal_grant_with_ver',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: tGrant,
        })
      }
      if (requested.has('usr_heal_still_frozen')) {
        subjects.push({
          sub: 'usr_heal_still_frozen',
          frozen: true,
          deletionRequested: false,
          securityVersion: 4,
          revokedBefore: tGrant,
        })
      }
      if (requested.has('usr_heal_unfrozen_same_ver')) {
        subjects.push({
          sub: 'usr_heal_unfrozen_same_ver',
          frozen: false,
          deletionRequested: false,
          securityVersion: 5,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_del_req')) {
        subjects.push({
          sub: 'usr_heal_del_req',
          frozen: false,
          deletionRequested: true,
          securityVersion: 3,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_cas_del')) {
        // Concurrent user.deleted arrives at v3 while checkRevocation is in flight
        await h.db
          .prepare(
            "UPDATE identra_identity_links SET status='revoked', last_security_version=3 WHERE issuer=? AND subject='usr_heal_cas_del'",
          )
          .bind(ISSUER_URL)
          .run()
        subjects.push({
          sub: 'usr_heal_cas_del',
          frozen: false,
          deletionRequested: false,
          securityVersion: 3,
          revokedBefore: null,
        })
      }
      return Response.json({
        checkedAt: new Date(nowMs).toISOString(),
        subjects,
        sessions: [],
      })
    })

    const reconcileReport = await reconcileIdentraRevocations(h.db, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      now: nowMs,
      fetch: provider.mockFetch,
    })
    assert.equal(reconcileReport.skipped, false)
    assert.equal(reconcileReport.healedCount, 2)
    assert.equal(reconcileReport.frozenCount, 1)

    // Verify grant-revoked candidates were NOT suppressed via sinceSecurityVersion
    const sentSince = (lastReconcileBody?.sinceSecurityVersion ?? {}) as Record<
      string,
      number
    >
    assert.equal('usr_heal_grant_with_ver' in sentSince, false)
    assert.equal('usr_heal_still_frozen' in sentSince, false)
    assert.equal('usr_heal_unfrozen_same_ver' in sentSince, false)

    // Verify resulting D1 statuses match Identra's authoritative state exactly
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_grant_with_ver',
        )
      )?.status,
      'active',
      'User A must heal to active despite User B deletion + User A version fence',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_unfrozen_same_ver',
        )
      )?.status,
      'active',
      'Unfrozen user at equal stored securityVersion must heal to active',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_still_frozen',
        )
      )?.status,
      'frozen',
      'Still-frozen user must reconcile to frozen (never active)',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_deleted_only',
        )
      )?.status,
      'revoked',
      'Deleted-only user must stay revoked',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_grant_then_deleted',
        )
      )?.status,
      'revoked',
      'User with grant.revoked followed by user.deleted must stay revoked',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_del_req',
        )
      )?.status,
      'revoked',
      'Grant-revoked link with deletionRequested=true must stay revoked (never relaxed to frozen or active)',
    )
    const casDelLink = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_heal_cas_del',
    )
    assert.equal(
      casDelLink?.status,
      'revoked',
      'Concurrent user.deleted advancing last_security_version mid-reconcile must block CAS healing',
    )
    assert.equal(casDelLink?.lastSecurityVersion, 3)

    // 18c. Healed User A can re-consent even reusing an older Identra session (authTime < revokedBefore)
    const healedJar = new CookieJar()
    const healedStart = await h.request('/api/auth/identra/login', {
      jar: healedJar,
    })
    const healedCb = provider.authorize(healedStart.headers.get('location')!, {
      sub: 'usr_heal_grant_with_ver',
      email: 'heal-grant-ver@example.com',
      emailVerified: true,
      sid: 'ses_h1_reconsent',
      authTime: Math.floor(Date.parse(tGrant) / 1000) - 3600,
      securityVersion: 2,
    })
    const healedCbRes = await h.request(healedCb, { jar: healedJar })
    assert.equal(healedCbRes.status, 302)
    assert.equal(healedCbRes.headers.get('location'), '/workspace')
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: healedJar.header() }),
      }),
    )

    // Still-frozen User D is blocked with account_frozen
    const frozenJar = new CookieJar()
    const frozenStart = await h.request('/api/auth/identra/login', {
      jar: frozenJar,
    })
    const frozenCb = provider.authorize(frozenStart.headers.get('location')!, {
      sub: 'usr_heal_still_frozen',
      email: 'heal-frozen@example.com',
      emailVerified: true,
      sid: 'ses_h4_retry',
      securityVersion: 4,
    })
    const frozenCbRes = await h.request(frozenCb, { jar: frozenJar })
    assert.equal(frozenCbRes.status, 302)
    assert.equal(
      frozenCbRes.headers.get('location'),
      '/signin?identra_error=account_frozen',
    )

    // Deleted User C (`grant.revoked` then `user.deleted`) stays blocked with account_revoked
    const delBothJar = new CookieJar()
    const delBothStart = await h.request('/api/auth/identra/login', {
      jar: delBothJar,
    })
    const delBothCb = provider.authorize(
      delBothStart.headers.get('location')!,
      {
        sub: 'usr_heal_grant_then_deleted',
        email: 'heal-both@example.com',
        emailVerified: true,
        sid: 'ses_h3_retry',
        securityVersion: 4,
      },
    )
    const delBothCbRes = await h.request(delBothCb, { jar: delBothJar })
    assert.equal(delBothCbRes.status, 302)
    assert.equal(
      delBothCbRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )

    // 18d. Special encodeURIComponent characters in issuer path & subject match faithfully
    const specialIssuer = 'https://id.example.com/tenant+one/$&;,=@[a]'
    const specialSubject = 'usr+sub/1@example'
    const specialUser = await h.db
      .prepare(
        "SELECT id FROM platform_users WHERE email='heal-grant-ver@example.com'",
      )
      .first<{ id: number }>()
    assert.ok(specialUser)
    await h.db.batch([
      identraPlatform.prepareIdentraGrantRevocationFence(
        h.db,
        specialIssuer,
        specialSubject,
        tGrant,
      ),
      h.db
        .prepare(
          `INSERT INTO identra_identity_links (
            id,issuer,subject,user_id,external_email,external_email_verified,
            status,last_security_version,linked_at,updated_at
          ) VALUES (?,?,?,?,?,1,'revoked',1,?,?)`,
        )
        .bind(
          `lnk_special_${randomBytes(4).toString('hex')}`,
          specialIssuer,
          specialSubject,
          specialUser.id,
          'special@example.com',
          tGrant,
          tGrant,
        ),
    ])
    const specialCandidates =
      await identraPlatform.listGrantRevokedIdentraLinksForReconciliation(
        h.db,
        specialIssuer,
      )
    assert.equal(specialCandidates.length, 1)
    assert.equal(specialCandidates[0]?.subject, specialSubject)
    assert.equal(
      await identraPlatform.healGrantRevokedIdentraIdentityLink(h.db, {
        issuer: specialIssuer,
        subject: specialSubject,
        status: 'active',
        securityVersion: 1,
        expectedSecurityVersion: 1,
      }),
      true,
      'healGrantRevokedIdentraIdentityLink must match all encodeURIComponent issuer/subject characters',
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          specialIssuer,
          specialSubject,
        )
      )?.status,
      'active',
    )

    // 18e. Instant callback self-healing BEFORE cron runs (active heals, frozen -> account_frozen,
    // deletionRequested / deleted / 503 / no-fence / concurrent CAS races -> stay revoked + account_revoked)
    for (const sub of [
      'usr_heal_cb_active',
      'usr_heal_cb_frozen',
      'usr_heal_cb_deleted',
      'usr_heal_cb_delreq',
      'usr_heal_cb_503',
      'usr_heal_cb_cas_del',
      'usr_heal_cb_race_grant',
    ]) {
      await h.db.batch([
        identraPlatform.prepareIdentraGrantRevocationFence(
          h.db,
          ISSUER_URL,
          sub,
          tGrant,
        ),
        h.db
          .prepare(
            "UPDATE identra_identity_links SET status='revoked', updated_at=? WHERE issuer=? AND subject=?",
          )
          .bind(tGrant, ISSUER_URL, sub),
      ])
    }

    let checkRevocationCalls = 0
    provider.setRevocationHandler(async (body) => {
      checkRevocationCalls += 1
      const requested = new Set(
        Array.isArray(body.subjects) ? (body.subjects as string[]) : [],
      )
      if (requested.has('usr_heal_cb_503')) {
        return new Response('Service Unavailable', { status: 503 })
      }
      const subjects: Array<Record<string, unknown>> = []
      if (requested.has('usr_heal_cb_active')) {
        subjects.push({
          sub: 'usr_heal_cb_active',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_cb_frozen')) {
        subjects.push({
          sub: 'usr_heal_cb_frozen',
          frozen: true,
          deletionRequested: false,
          securityVersion: 3,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_cb_delreq')) {
        subjects.push({
          sub: 'usr_heal_cb_delreq',
          frozen: false,
          deletionRequested: true,
          securityVersion: 3,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_cb_cas_del')) {
        // Concurrent user.deleted at v3 arrives while checkRevocation is in flight
        await h.db
          .prepare(
            "UPDATE identra_identity_links SET status='revoked', last_security_version=3 WHERE issuer=? AND subject='usr_heal_cb_cas_del'",
          )
          .bind(ISSUER_URL)
          .run()
        subjects.push({
          sub: 'usr_heal_cb_cas_del',
          frozen: false,
          deletionRequested: false,
          securityVersion: 3,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_cb_race_grant')) {
        // Concurrent grant.revoked lands AFTER tx.createdAt while checkRevocation is in flight
        await identraPlatform
          .prepareIdentraGrantRevocationFence(
            h.db,
            ISSUER_URL,
            'usr_heal_cb_race_grant',
            new Date(Date.now() + 60_000).toISOString(),
          )
          .run()
        subjects.push({
          sub: 'usr_heal_cb_race_grant',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: null,
        })
      }
      // `usr_heal_cb_deleted` is omitted (deleted on Identra)
      return Response.json({
        checkedAt: new Date().toISOString(),
        subjects,
        sessions: [],
      })
    })

    // Callback heals active grant-revoked link immediately and mints session
    const cbActiveJar = new CookieJar()
    const cbActiveStart = await h.request('/api/auth/identra/login', {
      jar: cbActiveJar,
    })
    const cbActiveRes = await h.request(
      provider.authorize(cbActiveStart.headers.get('location')!, {
        sub: 'usr_heal_cb_active',
        email: 'heal-cb-active@example.com',
        emailVerified: true,
        sid: 'ses_h6_reconsent',
        authTime: Math.floor(Date.parse(tGrant) / 1000) - 3600,
        securityVersion: 2,
      }),
      { jar: cbActiveJar },
    )
    assert.equal(cbActiveRes.status, 302)
    assert.equal(cbActiveRes.headers.get('location'), '/workspace')
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: cbActiveJar.header() }),
      }),
    )
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_cb_active',
        )
      )?.status,
      'active',
    )

    // Callback refuses still-frozen link and transitions it to frozen (no session minted)
    const cbFrozenJar = new CookieJar()
    const cbFrozenStart = await h.request('/api/auth/identra/login', {
      jar: cbFrozenJar,
    })
    const cbFrozenRes = await h.request(
      provider.authorize(cbFrozenStart.headers.get('location')!, {
        sub: 'usr_heal_cb_frozen',
        email: 'heal-cb-frozen@example.com',
        emailVerified: true,
        sid: 'ses_h7_retry',
        securityVersion: 3,
      }),
      { jar: cbFrozenJar },
    )
    assert.equal(cbFrozenRes.status, 302)
    assert.equal(
      cbFrozenRes.headers.get('location'),
      '/signin?identra_error=account_frozen',
    )
    assert.equal(cbFrozenJar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_cb_frozen',
        )
      )?.status,
      'frozen',
    )

    // Callback keeps deletionRequested=true link revoked and returns account_revoked
    const cbDelReqJar = new CookieJar()
    const cbDelReqStart = await h.request('/api/auth/identra/login', {
      jar: cbDelReqJar,
    })
    const cbDelReqRes = await h.request(
      provider.authorize(cbDelReqStart.headers.get('location')!, {
        sub: 'usr_heal_cb_delreq',
        email: 'heal-cb-delreq@example.com',
        emailVerified: true,
        sid: 'ses_h9_retry',
        securityVersion: 3,
      }),
      { jar: cbDelReqJar },
    )
    assert.equal(cbDelReqRes.status, 302)
    assert.equal(
      cbDelReqRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(cbDelReqJar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_cb_delreq',
        )
      )?.status,
      'revoked',
    )

    // Callback keeps deleted/omitted link revoked and returns account_revoked
    const cbDelJar = new CookieJar()
    const cbDelStart = await h.request('/api/auth/identra/login', {
      jar: cbDelJar,
    })
    const cbDelRes = await h.request(
      provider.authorize(cbDelStart.headers.get('location')!, {
        sub: 'usr_heal_cb_deleted',
        email: 'heal-cb-deleted@example.com',
        emailVerified: true,
        sid: 'ses_h8_retry',
        securityVersion: 2,
      }),
      { jar: cbDelJar },
    )
    assert.equal(cbDelRes.status, 302)
    assert.equal(
      cbDelRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(cbDelJar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_cb_deleted',
        )
      )?.status,
      'revoked',
    )

    // Callback fails closed when Identra checkRevocation returns 503
    const cb503Jar = new CookieJar()
    const cb503Start = await h.request('/api/auth/identra/login', {
      jar: cb503Jar,
    })
    const cb503Res = await h.request(
      provider.authorize(cb503Start.headers.get('location')!, {
        sub: 'usr_heal_cb_503',
        email: 'heal-cb-503@example.com',
        emailVerified: true,
        sid: 'ses_h10_retry',
        securityVersion: 2,
      }),
      { jar: cb503Jar },
    )
    assert.equal(cb503Res.status, 302)
    assert.equal(
      cb503Res.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(cb503Jar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_cb_503',
        )
      )?.status,
      'revoked',
    )

    // Callback immediately rejects genuine user.deleted link (no fence:grant) without calling checkRevocation
    const callsBeforeNoFence = checkRevocationCalls
    const cbNoFenceJar = new CookieJar()
    const cbNoFenceStart = await h.request('/api/auth/identra/login', {
      jar: cbNoFenceJar,
    })
    const cbNoFenceRes = await h.request(
      provider.authorize(cbNoFenceStart.headers.get('location')!, {
        sub: 'usr_heal_deleted_only',
        email: 'heal-del@example.com',
        emailVerified: true,
        sid: 'ses_h2_retry',
        securityVersion: 3,
      }),
      { jar: cbNoFenceJar },
    )
    assert.equal(cbNoFenceRes.status, 302)
    assert.equal(
      cbNoFenceRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(
      checkRevocationCalls,
      callsBeforeNoFence,
      'Revoked link without fence:grant must be rejected immediately without calling checkRevocation',
    )

    // Callback fails closed on concurrent user.deleted advancing version during checkRevocation
    const cbCasDelJar = new CookieJar()
    const cbCasDelStart = await h.request('/api/auth/identra/login', {
      jar: cbCasDelJar,
    })
    const cbCasDelRes = await h.request(
      provider.authorize(cbCasDelStart.headers.get('location')!, {
        sub: 'usr_heal_cb_cas_del',
        email: 'heal-cb-cas-del@example.com',
        emailVerified: true,
        sid: 'ses_h11_retry',
        securityVersion: 3,
      }),
      { jar: cbCasDelJar },
    )
    assert.equal(cbCasDelRes.status, 302)
    assert.equal(
      cbCasDelRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(cbCasDelJar.get('__Host-chronoframe-auth'), undefined)
    const cbCasDelLink = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_heal_cb_cas_del',
    )
    assert.equal(cbCasDelLink?.status, 'revoked')
    assert.equal(cbCasDelLink?.lastSecurityVersion, 3)

    // Callback fails closed on concurrent grant.revoked landing >= tx.createdAt during checkRevocation
    const cbRaceGrantJar = new CookieJar()
    const cbRaceGrantStart = await h.request('/api/auth/identra/login', {
      jar: cbRaceGrantJar,
    })
    const cbRaceGrantRes = await h.request(
      provider.authorize(cbRaceGrantStart.headers.get('location')!, {
        sub: 'usr_heal_cb_race_grant',
        email: 'heal-cb-race-grant@example.com',
        emailVerified: true,
        sid: 'ses_h12_retry',
        securityVersion: 2,
      }),
      { jar: cbRaceGrantJar },
    )
    assert.equal(cbRaceGrantRes.status, 302)
    assert.equal(
      cbRaceGrantRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(cbRaceGrantJar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_cb_race_grant',
        )
      )?.status,
      'revoked',
    )

    // 18f. Reconcile TOCTOU regression: grant fence (`revokedBefore`) MUST be written
    // BEFORE `healGrantRevokedIdentraIdentityLink` activates the link, so a callback
    // initiated between the old fence and the new `revokedBefore` cutoff leaves no
    // surviving session when reconciliation pauses after writing the fence and before healing.
    await loginSub(
      'usr_heal_toctou',
      'heal-toctou@example.com',
      'ses_h13_init',
      2,
    )
    const toctouNowMs = Date.now()
    const tOldFence = new Date(toctouNowMs - 180_000).toISOString()
    const tBetween = new Date(toctouNowMs - 120_000).toISOString()
    const tNewCutoff = new Date(toctouNowMs - 60_000).toISOString()
    const toctouLinkRow = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_heal_toctou',
    )
    assert.ok(toctouLinkRow)
    await h.db.batch([
      identraPlatform.prepareIdentraGrantRevocationFence(
        h.db,
        ISSUER_URL,
        'usr_heal_toctou',
        tOldFence,
      ),
      h.db
        .prepare(
          "UPDATE identra_identity_links SET status='revoked', updated_at=? WHERE issuer=? AND subject=?",
        )
        .bind(tOldFence, ISSUER_URL, 'usr_heal_toctou'),
      h.db
        .prepare('DELETE FROM platform_auth_sessions WHERE user_id=?')
        .bind(toctouLinkRow.userId),
    ])

    // Prepare an in-flight OIDC callback initiated between `tOldFence` and `tNewCutoff`
    const pausedCbJar = new CookieJar()
    const pausedCbStart = await h.request('/api/auth/identra/login', {
      jar: pausedCbJar,
    })
    const pausedCbAuthUrl = pausedCbStart.headers.get('location')!
    const pausedCbState = new URL(pausedCbAuthUrl).searchParams.get('state')!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(tBetween, pausedCbState)
      .run()
    const pausedCbUrl = provider.authorize(pausedCbAuthUrl, {
      sub: 'usr_heal_toctou',
      email: 'heal-toctou@example.com',
      emailVerified: true,
      sid: 'ses_h13_mid_cutoff',
      securityVersion: 2,
    })

    // Also prepare a second in-flight callback initiated at `tBetween` to verify
    // post-heal rejection against the persisted `tNewCutoff` fence
    const postHealStaleJar = new CookieJar()
    const postHealStaleStart = await h.request('/api/auth/identra/login', {
      jar: postHealStaleJar,
    })
    const postHealStaleAuthUrl = postHealStaleStart.headers.get('location')!
    const postHealStaleState = new URL(postHealStaleAuthUrl).searchParams.get(
      'state',
    )!
    await h.db
      .prepare('UPDATE identra_auth_tx SET created_at=? WHERE state=?')
      .bind(tBetween, postHealStaleState)
      .run()
    const postHealStaleUrl = provider.authorize(postHealStaleAuthUrl, {
      sub: 'usr_heal_toctou',
      email: 'heal-toctou@example.com',
      emailVerified: true,
      sid: 'ses_h13_post_heal_stale',
      securityVersion: 2,
    })

    provider.setRevocationHandler((body) => {
      const requested = new Set(
        Array.isArray(body.subjects) ? (body.subjects as string[]) : [],
      )
      const subjects: Array<Record<string, unknown>> = []
      if (requested.has('usr_heal_toctou')) {
        subjects.push({
          sub: 'usr_heal_toctou',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: tNewCutoff,
        })
      }
      return Response.json({
        checkedAt: new Date(toctouNowMs).toISOString(),
        subjects,
        sessions: [],
      })
    })

    // Intercept reconciliation right BEFORE `healGrantRevokedIdentraIdentityLink`
    // executes `UPDATE identra_identity_links` for `usr_heal_toctou`
    let pausedBeforeHealRan = false
    const pausedDb: PlatformD1 = {
      batch: (statements) => h.db.batch(statements),
      prepare(query: string) {
        const stmt = h.db.prepare(query)
        if (
          query.includes('UPDATE identra_identity_links') &&
          query.includes("status='revoked'")
        ) {
          const wrapStmt = (target: D1Statement): D1Statement => ({
            bind(...values: Parameters<D1Statement['bind']>) {
              const bound = target.bind(...values)
              if (values.includes('usr_heal_toctou')) {
                return {
                  bind: (...next: Parameters<D1Statement['bind']>) =>
                    wrapStmt(bound.bind(...next)),
                  first: <T>() => bound.first<T>(),
                  async run() {
                    if (!pausedBeforeHealRan) {
                      pausedBeforeHealRan = true
                      // Assert fence was already written to `tNewCutoff` BEFORE heal ran
                      const fenceBeforeHeal =
                        await identraPlatform.getIdentraRevocationFence(
                          h.db,
                          ISSUER_URL,
                          'usr_heal_toctou',
                        )
                      assert.equal(
                        fenceBeforeHeal.grantRevokedAtMs,
                        Date.parse(tNewCutoff),
                        'Reconciliation must persist the new revokedBefore grant fence before healing the link',
                      )
                      // Complete callback started between `tOldFence` and `tNewCutoff` while paused
                      const cbRes = await h.request(pausedCbUrl, {
                        jar: pausedCbJar,
                      })
                      assert.equal(cbRes.status, 302)
                      assert.equal(
                        cbRes.headers.get('location'),
                        '/signin?identra_error=account_revoked',
                      )
                      assert.equal(
                        pausedCbJar.get('__Host-chronoframe-auth'),
                        undefined,
                      )
                    }
                    return bound.run()
                  },
                }
              }
              return bound
            },
            first: <T>() => target.first<T>(),
            run: () => target.run(),
          })
          return wrapStmt(stmt)
        }
        return stmt
      },
    }

    const toctouReconcileReport = await reconcileIdentraRevocations(pausedDb, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      now: toctouNowMs,
      fetch: provider.mockFetch,
    })
    assert.equal(pausedBeforeHealRan, true)
    assert.equal(toctouReconcileReport.healedCount, 1)
    assert.equal(
      (
        await identraPlatform.getIdentraIdentityLinkBySubject(
          h.db,
          ISSUER_URL,
          'usr_heal_toctou',
        )
      )?.status,
      'active',
    )
    assert.equal(
      await h.db
        .prepare('SELECT id FROM platform_auth_sessions WHERE user_id=?')
        .bind(toctouLinkRow.userId)
        .first(),
      null,
      'Paused pre-cutoff callback must leave no surviving session',
    )

    // Even after heal activates the link, pre-cutoff callbacks remain blocked
    const postHealStaleRes = await h.request(postHealStaleUrl, {
      jar: postHealStaleJar,
    })
    assert.equal(postHealStaleRes.status, 302)
    assert.equal(
      postHealStaleRes.headers.get('location'),
      '/signin?identra_error=account_revoked',
    )
    assert.equal(postHealStaleJar.get('__Host-chronoframe-auth'), undefined)
    assert.equal(
      await h.db
        .prepare('SELECT id FROM platform_auth_sessions WHERE user_id=?')
        .bind(toctouLinkRow.userId)
        .first(),
      null,
    )

    // Fresh re-consent initiated AFTER `tNewCutoff` succeeds cleanly (even with older authTime)
    const freshToctouJar = new CookieJar()
    const freshToctouStart = await h.request('/api/auth/identra/login', {
      jar: freshToctouJar,
    })
    const freshToctouRes = await h.request(
      provider.authorize(freshToctouStart.headers.get('location')!, {
        sub: 'usr_heal_toctou',
        email: 'heal-toctou@example.com',
        emailVerified: true,
        sid: 'ses_h13_fresh_reconsent',
        authTime: Math.floor(Date.parse(tOldFence) / 1000) - 3600,
        securityVersion: 2,
      }),
      { jar: freshToctouJar },
    )
    assert.equal(freshToctouRes.status, 302)
    assert.equal(freshToctouRes.headers.get('location'), '/workspace')
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: freshToctouJar.header() }),
      }),
    )

    // 18g. Failed heal CAS must NOT skip cutoff cleanup (e.g., when a concurrent callback
    // already moved the link to `active` after reconciliation snapshotted it as `revoked`):
    // pre-cutoff sessions & pending onboarding are still revoked, while post-cutoff sessions survive.
    const preCutoffJar = await loginSub(
      'usr_heal_failed_cas_cleanup',
      'heal-failed-cas-cleanup@example.com',
      'ses_h14_pre',
      2,
    )
    const postCutoffJar = await loginSub(
      'usr_heal_failed_cas_cleanup',
      'heal-failed-cas-cleanup@example.com',
      'ses_h14_post',
      2,
    )
    const cleanupNowMs = Date.now()
    const tCleanupPre = new Date(cleanupNowMs - 120_000).toISOString()
    const tCleanupCutoff = new Date(cleanupNowMs - 60_000).toISOString()
    const tCleanupPost = new Date(cleanupNowMs - 10_000).toISOString()
    const cleanupFutureIso = new Date(cleanupNowMs + 600_000).toISOString()
    await h.db.batch([
      identraPlatform.prepareIdentraGrantRevocationFence(
        h.db,
        ISSUER_URL,
        'usr_heal_failed_cas_cleanup',
        tCleanupPre,
      ),
      h.db
        .prepare(
          "UPDATE identra_identity_links SET status='revoked', updated_at=? WHERE issuer=? AND subject=?",
        )
        .bind(tCleanupPre, ISSUER_URL, 'usr_heal_failed_cas_cleanup'),
      h.db
        .prepare(
          'UPDATE identra_session_meta SET created_at=? WHERE issuer=? AND subject=? AND identra_sid=?',
        )
        .bind(
          tCleanupPre,
          ISSUER_URL,
          'usr_heal_failed_cas_cleanup',
          'ses_h14_pre',
        ),
      h.db
        .prepare(
          'UPDATE identra_session_meta SET created_at=? WHERE issuer=? AND subject=? AND identra_sid=?',
        )
        .bind(
          tCleanupPost,
          ISSUER_URL,
          'usr_heal_failed_cas_cleanup',
          'ses_h14_post',
        ),
    ])
    const preCutoffObToken =
      await identraPlatform.createIdentraPendingOnboarding(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_heal_failed_cas_cleanup',
        identraSid: 'ses_h14_pre',
        externalEmail: 'heal-failed-cas-cleanup@example.com',
        externalEmailVerified: true,
        securityVersion: 2,
        initiatedAt: tCleanupPre,
        createdAt: tCleanupPre,
        expiresAt: cleanupFutureIso,
      })

    provider.setRevocationHandler(async (body) => {
      const requested = new Set(
        Array.isArray(body.subjects) ? (body.subjects as string[]) : [],
      )
      const subjects: Array<Record<string, unknown>> = []
      if (requested.has('usr_heal_failed_cas_cleanup')) {
        // Simulate a concurrent callback activating the link after snapshot so reconcile heal CAS returns false
        await h.db
          .prepare(
            "UPDATE identra_identity_links SET status='active' WHERE issuer=? AND subject='usr_heal_failed_cas_cleanup'",
          )
          .bind(ISSUER_URL)
          .run()
        subjects.push({
          sub: 'usr_heal_failed_cas_cleanup',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: tCleanupCutoff,
        })
      }
      return Response.json({
        checkedAt: new Date(cleanupNowMs).toISOString(),
        subjects,
        sessions: [],
      })
    })

    const failedCasReport = await reconcileIdentraRevocations(h.db, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      now: cleanupNowMs,
      fetch: provider.mockFetch,
    })
    assert.equal(failedCasReport.healedCount, 0)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: preCutoffJar.header() }),
      }),
      null,
      'Pre-cutoff session must still be revoked when heal CAS returns false',
    )
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: postCutoffJar.header() }),
      }),
      'Post-cutoff session must survive cutoff cleanup',
    )
    assert.equal(
      await identraPlatform.getValidIdentraPendingOnboarding(
        h.db,
        preCutoffObToken,
        cleanupNowMs,
      ),
      null,
      'Pre-cutoff pending onboarding must still be invalidated when heal CAS returns false',
    )

    // 18h. Failed frozen-heal CAS after a concurrent callback healed `revoked` -> `active`
    // and minted a session: reconciliation must re-read the link, freeze the active link,
    // persist the subject-version fence, invalidate pending onboarding, and revoke the session!
    // Also verify a stale freeze never regresses a newer-version `active` link or its session.
    await loginSub(
      'usr_heal_frozen_race',
      'heal-frozen-race@example.com',
      'ses_h15_init',
      2,
    )
    await loginSub(
      'usr_heal_delreq_race',
      'heal-delreq-race@example.com',
      'ses_h16_init',
      2,
    )
    const staleKeepJar = await loginSub(
      'usr_heal_stale_freeze_race',
      'heal-stale-freeze@example.com',
      'ses_h17_v6',
      6,
    )
    const raceNowMs = Date.now()
    const tRaceGrant = new Date(raceNowMs - 120_000).toISOString()
    const raceFutureIso = new Date(raceNowMs + 600_000).toISOString()
    for (const sub of [
      'usr_heal_frozen_race',
      'usr_heal_delreq_race',
      'usr_heal_stale_freeze_race',
    ]) {
      await h.db.batch([
        identraPlatform.prepareIdentraGrantRevocationFence(
          h.db,
          ISSUER_URL,
          sub,
          tRaceGrant,
        ),
        h.db
          .prepare(
            "UPDATE identra_identity_links SET status='revoked', last_security_version=2, updated_at=? WHERE issuer=? AND subject=?",
          )
          .bind(tRaceGrant, ISSUER_URL, sub),
      ])
    }
    const frozenRaceObToken =
      await identraPlatform.createIdentraPendingOnboarding(h.db, {
        issuer: ISSUER_URL,
        subject: 'usr_heal_frozen_race',
        identraSid: 'ses_h15_ob',
        externalEmail: 'heal-frozen-race@example.com',
        externalEmailVerified: true,
        securityVersion: 2,
        expiresAt: raceFutureIso,
      })

    const racedJars: { frozen?: CookieJar; delreq?: CookieJar } = {}
    let simulatedCallbackRaces = false

    provider.setRevocationHandler(async (body) => {
      const requested = new Set(
        Array.isArray(body.subjects) ? (body.subjects as string[]) : [],
      )
      // When reconciliation calls checkRevocation for the batch, first let concurrent
      // callbacks see active@2, heal `revoked` -> `active`, and mint sessions; also
      // advance `usr_heal_stale_freeze_race` to active@6 (newer than stale freeze@4).
      if (
        !simulatedCallbackRaces &&
        requested.has('usr_heal_frozen_race') &&
        requested.has('usr_heal_delreq_race') &&
        requested.has('usr_heal_stale_freeze_race')
      ) {
        simulatedCallbackRaces = true
        // Callback 1 heals `usr_heal_frozen_race` at active@2 and mints a session
        const cb1Jar = new CookieJar()
        const cb1Start = await h.request('/api/auth/identra/login', {
          jar: cb1Jar,
        })
        const cb1Res = await h.request(
          provider.authorize(cb1Start.headers.get('location')!, {
            sub: 'usr_heal_frozen_race',
            email: 'heal-frozen-race@example.com',
            emailVerified: true,
            sid: 'ses_h15_raced_cb',
            securityVersion: 2,
          }),
          { jar: cb1Jar },
        )
        assert.equal(cb1Res.status, 302)
        assert.equal(cb1Res.headers.get('location'), '/workspace')
        racedJars.frozen = cb1Jar

        // Callback 2 heals `usr_heal_delreq_race` at active@2 and mints a session
        const cb2Jar = new CookieJar()
        const cb2Start = await h.request('/api/auth/identra/login', {
          jar: cb2Jar,
        })
        const cb2Res = await h.request(
          provider.authorize(cb2Start.headers.get('location')!, {
            sub: 'usr_heal_delreq_race',
            email: 'heal-delreq-race@example.com',
            emailVerified: true,
            sid: 'ses_h16_raced_cb',
            securityVersion: 2,
          }),
          { jar: cb2Jar },
        )
        assert.equal(cb2Res.status, 302)
        assert.equal(cb2Res.headers.get('location'), '/workspace')
        racedJars.delreq = cb2Jar

        // Concurrent newer unfreeze advances `usr_heal_stale_freeze_race` to active@6
        await h.db
          .prepare(
            "UPDATE identra_identity_links SET status='active', last_security_version=6 WHERE issuer=? AND subject='usr_heal_stale_freeze_race'",
          )
          .bind(ISSUER_URL)
          .run()

        // Reconciliation itself now receives the later freeze@3, deletionRequested@3, and stale freeze@4
        return Response.json({
          checkedAt: new Date(raceNowMs).toISOString(),
          subjects: [
            {
              sub: 'usr_heal_frozen_race',
              frozen: true,
              deletionRequested: false,
              securityVersion: 3,
              revokedBefore: null,
            },
            {
              sub: 'usr_heal_delreq_race',
              frozen: false,
              deletionRequested: true,
              securityVersion: 3,
              revokedBefore: null,
            },
            {
              sub: 'usr_heal_stale_freeze_race',
              frozen: true,
              deletionRequested: false,
              securityVersion: 4,
              revokedBefore: null,
            },
          ],
          sessions: [],
        })
      }

      // Single-subject live checks from the concurrent callbacks observe pre-freeze active@2
      const subjects: Array<Record<string, unknown>> = []
      if (requested.has('usr_heal_frozen_race')) {
        subjects.push({
          sub: 'usr_heal_frozen_race',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: null,
        })
      }
      if (requested.has('usr_heal_delreq_race')) {
        subjects.push({
          sub: 'usr_heal_delreq_race',
          frozen: false,
          deletionRequested: false,
          securityVersion: 2,
          revokedBefore: null,
        })
      }
      return Response.json({
        checkedAt: new Date(raceNowMs).toISOString(),
        subjects,
        sessions: [],
      })
    })

    const frozenRaceReport = await reconcileIdentraRevocations(h.db, {
      encryptionSecret: h.storageSecret,
      portalOrigin: PORTAL_ORIGIN,
      now: raceNowMs,
      fetch: provider.mockFetch,
    })
    assert.equal(simulatedCallbackRaces, true)
    assert.ok(racedJars.frozen)
    assert.ok(racedJars.delreq)
    assert.equal(frozenRaceReport.frozenCount, 2)

    // Frozen raced subject: re-read applied `frozen@3`, persisted version fence,
    // invalidated onboarding, and revoked the callback-minted session!
    const frozenRaceLink =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_heal_frozen_race',
      )
    assert.equal(frozenRaceLink?.status, 'frozen')
    assert.equal(frozenRaceLink?.lastSecurityVersion, 3)
    assert.equal(
      (
        await identraPlatform.getIdentraRevocationFence(
          h.db,
          ISSUER_URL,
          'usr_heal_frozen_race',
        )
      ).minSecurityVersion,
      3,
    )
    assert.equal(
      await identraPlatform.getValidIdentraPendingOnboarding(
        h.db,
        frozenRaceObToken,
        raceNowMs,
      ),
      null,
    )
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: racedJars.frozen.header() }),
      }),
      null,
      'Callback-minted session for a frozen subject must be revoked on the same reconciliation run',
    )

    // deletionRequested raced subject: re-read froze the callback-activated link and revoked its session!
    const delreqRaceLink =
      await identraPlatform.getIdentraIdentityLinkBySubject(
        h.db,
        ISSUER_URL,
        'usr_heal_delreq_race',
      )
    assert.equal(delreqRaceLink?.status, 'frozen')
    assert.equal(delreqRaceLink?.lastSecurityVersion, 3)
    assert.equal(
      await auth.api.getSession({
        headers: new Headers({ cookie: racedJars.delreq.header() }),
      }),
      null,
      'Callback-minted session for a deletionRequested subject must be revoked on the same reconciliation run',
    )

    // Stale freeze@4 must NOT regress newer active@6 or revoke its session!
    const staleKeepLink = await identraPlatform.getIdentraIdentityLinkBySubject(
      h.db,
      ISSUER_URL,
      'usr_heal_stale_freeze_race',
    )
    assert.equal(staleKeepLink?.status, 'active')
    assert.equal(staleKeepLink?.lastSecurityVersion, 6)
    assert.ok(
      await auth.api.getSession({
        headers: new Headers({ cookie: staleKeepJar.header() }),
      }),
      'Stale freeze must not revoke a newer-version active link session',
    )
  } finally {
    await h.dispose()
  }
})
