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

let cachedSdkModules: {
  constants: any
  errors: any
  oidc: any
  webhooks: any
} | null = null

async function loadSdkModules() {
  if (!cachedSdkModules) {
    const [constants, errors, oidc, webhooks] = await Promise.all([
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
    ])
    cachedSdkModules = { constants, errors, oidc, webhooks }
  }
  return cachedSdkModules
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
    const db = await mf.getD1Database('DB')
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
        db as any,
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

  const requestStore = new AsyncLocalStorage<{ request: Request }>()
  const app = h3.createApp()

  app.use(
    h3.defineEventHandler((event) => {
      const store = requestStore.getStore()
      event.context.cloudflare = {
        env: { DB: db, EMAIL: emailBinding },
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
      db as any,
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
  ): Promise<{ response: Response; data: any }> {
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
    let data: any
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
      userId = Number(sess.data.user.id)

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
        totpUri = enableTotp.data.totpURI
        backupCodes = enableTotp.data.backupCodes
        const verifyTotp = await authApi('/two-factor/verify-totp', {
          body: { code: generateTotpFromUri(totpUri!) },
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
        if (!backupCodes.length && Array.isArray(enableOtp.data.backupCodes)) {
          backupCodes = enableOtp.data.backupCodes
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
        totpUri = enableTotp.data.totpURI
        backupCodes = enableTotp.data.backupCodes
        const verifyTotp = await authApi('/two-factor/verify-totp', {
          body: { code: generateTotpFromUri(totpUri!) },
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

    const rawRow = (await db
      .prepare("SELECT * FROM identra_sso_config WHERE id='default'")
      .first()) as Record<string, any>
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
    const afterPreserveRow = (await db
      .prepare("SELECT * FROM identra_sso_config WHERE id='default'")
      .first()) as Record<string, any>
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
      const txRow = (await h.db
        .prepare('SELECT * FROM identra_auth_tx WHERE state=?')
        .bind(state)
        .first()) as Record<string, any>
      assert.equal(txRow.return_to, '/workspace', `failed for ${badReturnTo}`)
      assert.equal(txRow.purpose, 'login')
      assert.equal(
        createHash('sha256').update(txRow.code_verifier).digest('base64url'),
        new URL(loc).searchParams.get('code_challenge'),
      )
    }

    // 4d. Brand-new user auto-provisioning via UserInfo fallback (email/name omitted from ID Token)
    const startNewRes = await h.request(
      `/api/auth/identra/login?returnTo=${encodeURIComponent('/account/plan?plan=pro#billing')}`,
    )
    assert.equal(startNewRes.status, 302)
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

    const newUserJar = new CookieJar()
    const cbRes = await h.request(newCallbackUrl, { jar: newUserJar })
    assert.equal(cbRes.status, 302)
    assert.equal(
      cbRes.headers.get('location'),
      '/account/plan?plan=pro#billing',
    )
    assert.ok(provider.stats().userInfoCalls >= 1, 'UserInfo fallback must run')

    // Atomic single-use tx: replaying callback URL fails with transaction_expired
    const replayRes = await h.request(newCallbackUrl)
    assert.equal(replayRes.status, 302)
    assert.equal(
      replayRes.headers.get('location'),
      '/signin?identra_error=transaction_expired',
    )

    // Verify provisioned user, onboarding trigger, signup_offer, ZERO admin roles, default workspace, and cookie!
    const newUserRow = (await h.db
      .prepare(
        "SELECT * FROM platform_users WHERE email='newphoto@example.com'",
      )
      .first()) as Record<string, any>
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
    const sessionMeta = (await h.db
      .prepare('SELECT * FROM identra_session_meta WHERE session_id=?')
      .bind(Number(authSession.session.id))
      .first()) as Record<string, any>
    assert.ok(sessionMeta)
    assert.equal(sessionMeta.identra_sid, 'ses_new_01')
    assert.match(sessionMeta.id_token_hint_enc, /^v1:/)

    // 4e. RFC 9207 iss mismatch rejected
    const badIssStart = await h.request('/api/auth/identra/login')
    const badIssCb = provider.authorize(
      badIssStart.headers.get('location')!,
      {
        sub: 'usr_bad_iss',
        email: 'badiss@example.com',
        emailVerified: true,
      },
      { issOverride: 'https://rogue.issuer.example' },
    )
    const badIssRes = await h.request(badIssCb)
    assert.equal(badIssRes.status, 302)
    assert.equal(
      badIssRes.headers.get('location'),
      '/signin?identra_error=callback_failed',
    )

    // 4f. IdentraAssuranceError('EMAIL_NOT_VERIFIED') -> email_not_verified
    const unverifiedStart = await h.request('/api/auth/identra/login')
    const unverifiedCb = provider.authorize(
      unverifiedStart.headers.get('location')!,
      {
        sub: 'usr_unverified_01',
        email: 'unverified@example.com',
        emailVerified: false,
      },
    )
    const unverifiedRes = await h.request(unverifiedCb)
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

    const reloginStart = await h.request('/api/auth/identra/login')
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
    const reloginJar = new CookieJar()
    const reloginRes = await h.request(reloginCb, { jar: reloginJar })
    assert.equal(reloginRes.status, 302)
    assert.equal(reloginRes.headers.get('location'), '/workspace')
    const reloginSession = await h.createAuth().api.getSession({
      headers: new Headers({ cookie: reloginJar.header() }),
    })
    assert.equal(Number(reloginSession?.user.id), newUserRow.id)

    const updatedLink = (await h.db
      .prepare('SELECT * FROM identra_identity_links WHERE subject=?')
      .bind('usr_new_photographer_01')
      .first()) as Record<string, any>
    assert.equal(updatedLink.external_name, 'Ada Updated')
    assert.equal(updatedLink.external_email, 'updated-ext@example.com')
    assert.equal(
      updatedLink.last_security_version,
      3,
      'last_security_version must stay monotonic',
    )

    // Blocks frozen & revoked links, plus local suspended & deleted accounts
    const loginAttemptForExisting = async () => {
      const s = await h.request('/api/auth/identra/login')
      const cb = provider.authorize(s.headers.get('location')!, {
        sub: 'usr_new_photographer_01',
        email: 'updated-ext@example.com',
        emailVerified: true,
      })
      return h.request(cb)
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
    const collideStart = await h.request('/api/auth/identra/login')
    const collideCb = provider.authorize(
      collideStart.headers.get('location')!,
      {
        sub: 'usr_collision_sub_01',
        email: 'collision@example.com',
        emailVerified: true,
        name: 'External Collision',
      },
    )
    const collideJar = new CookieJar()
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
    const pendingRow = (await h.db
      .prepare('SELECT * FROM identra_pending_onboarding WHERE token=?')
      .bind(onboardingToken)
      .first()) as Record<string, any>
    assert.equal(pendingRow.mode, 'claim')
    assert.equal(pendingRow.conflict_user_id, localUser.userId)

    // Colliding local user checks: suspended, deleted, already-bound-other-sub
    const attemptCollision = async (email: string, sub: string) => {
      const s = await h.request('/api/auth/identra/login')
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
      })
      return h.request(cb)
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
      const s = await h.request('/api/auth/identra/login')
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        name: 'Claiming User',
        sid: `ses_claim_${sub}`,
      })
      const res = await h.request(cb)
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

    // 6c. session_mismatch when User B initiates link and User A hits callback
    const linkStartB1 = await h.request('/api/auth/identra/link', {
      jar: userB.jar,
    })
    const mismatchCb = provider.authorize(
      linkStartB1.headers.get('location')!,
      {
        sub: 'usr_mismatch_01',
        email: 'mismatch@uniiem.example',
        emailVerified: true,
      },
    )
    const mismatchRes = await h.request(mismatchCb, { jar: userA.jar })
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
    const ssoStart = await h.request('/api/auth/identra/login')
    const ssoCb = provider.authorize(ssoStart.headers.get('location')!, {
      sub: 'usr_lockout_guard_01',
      email: 'lockout@example.com',
      emailVerified: true,
    })
    const lockoutJar = new CookieJar()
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

    const s = await h.request('/api/auth/identra/login')
    const cb = provider.authorize(s.headers.get('location')!, {
      sub: 'usr_avatar_tester_01',
      email: 'avatar@example.com',
      emailVerified: true,
    })
    const jar = new CookieJar()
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
    const s = await h.request('/api/auth/identra/login')
    const cb = provider.authorize(s.headers.get('location')!, {
      sub: 'usr_rp_logout_01',
      email: 'rplogout@example.com',
      emailVerified: true,
      sid: 'ses_rp_logout_01',
    })
    const identraJar = new CookieJar()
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
      const s = await h.request('/api/auth/identra/login')
      const cb = provider.authorize(s.headers.get('location')!, {
        sub: 'usr_bcl_01',
        email: 'bcl@example.com',
        emailVerified: true,
        sid,
      })
      const jar = new CookieJar()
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

    const loginSub = async (sub: string, email: string, sid: string) => {
      const s = await h.request('/api/auth/identra/login')
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion: 1,
      })
      const jar = new CookieJar()
      assert.equal((await h.request(cb, { jar })).status, 302)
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
    const linkAfterSessionsRevoked = (await h.db
      .prepare('SELECT * FROM identra_identity_links WHERE subject=?')
      .bind('usr_wh_main_01')
      .first()) as Record<string, any>
    assert.equal(linkAfterSessionsRevoked.last_security_version, 3)

    // 3) user.frozen (revokes sessions + status='frozen')
    const whJar3 = await loginSub(
      'usr_wh_main_01',
      'wh-main@example.com',
      'ses_wh_3',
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
    const afterEmailLink = (await h.db
      .prepare('SELECT * FROM identra_identity_links WHERE subject=?')
      .bind('usr_wh_main_01')
      .first()) as Record<string, any>
    assert.equal(afterEmailLink.external_email, 'new-ext@uniiem.example')
    assert.equal(afterEmailLink.last_security_version, 7)

    // 6) user.deletion_requested (revokes sessions + sets status='frozen')
    const whJar4 = await loginSub(
      'usr_wh_main_01',
      'wh-main@example.com',
      'ses_wh_4',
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

    // 7) user.deleted (sets status='revoked')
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

    // 8) grant.revoked (on a second active user -> revokes sessions + sets status='revoked')
    const grantJar = await loginSub(
      'usr_wh_grant_02',
      'wh-grant@example.com',
      'ses_grant_1',
    )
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
      (
        (await h.db
          .prepare('SELECT status FROM identra_identity_links WHERE subject=?')
          .bind('usr_wh_grant_02')
          .first()) as { status: string }
      ).status,
      'revoked',
    )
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
      const s = await h.request('/api/auth/identra/login')
      const cb = provider.authorize(s.headers.get('location')!, {
        sub,
        email,
        emailVerified: true,
        sid,
        securityVersion,
      })
      const jar = new CookieJar()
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
      const msg = identraError(code, t, 'Uniiem Custom')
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
      assert.equal(viaAccountError, msg)
      assert.ok(
        !viaAccountError.includes('RAW_INTERNAL_PROVIDER_SECRET_DETAIL'),
      )
    }
    const unknownMsg = identraError('RAW_LEAKED_PROVIDER_ERROR', t, 'Uniiem ID')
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
