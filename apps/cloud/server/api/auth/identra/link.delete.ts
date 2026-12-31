import {
  deleteIdentraIdentityLink,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { getRequestHeaders } from 'h3'
import { requirePlatformSession } from '../../../../../shared/platform/context'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../shared/platform/runtime'
import { cloudAccount } from '../../../utils/cloud-account'
import {
  IdentraRouteError,
  checkIdentraRateLimit,
  defineIdentraHandler,
  readOptionalIdentraJsonBody,
  resolveIdentraEncryptionSecret,
} from '../../../utils/identra'

const FRESH_SESSION_MAX_AGE_MS = 10 * 60_000

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin, true)
  const user = await requirePlatformSession(event, config)

  const body = await readOptionalIdentraJsonBody(event, 4096)
  const currentPassword =
    typeof body.currentPassword === 'string'
      ? body.currentPassword
      : typeof body.password === 'string'
        ? body.password
        : ''
  if (currentPassword.length > 128) {
    throw new IdentraRouteError(400, 'invalid_credentials', 'Invalid password')
  }

  const auth = await cloudAccount(event)
  const session = await auth.api.getSession({
    headers: new Headers(getRequestHeaders(event) as HeadersInit),
  })
  const createdAt = session
    ? new Date(session.session.createdAt).getTime()
    : NaN
  if (
    !session ||
    Number(session.user.id) !== user.userId ||
    !Number.isFinite(createdAt)
  ) {
    throw new IdentraRouteError(
      401,
      'SESSION_IS_NOT_FRESH',
      'Authentication required',
    )
  }

  const db = platformDatabase(event)
  const isFresh = Date.now() - createdAt <= FRESH_SESSION_MAX_AGE_MS
  const credential = await db
    .prepare(
      "SELECT password FROM platform_accounts WHERE user_id=? AND provider_id='credential' AND password IS NOT NULL AND password<>'' LIMIT 1",
    )
    .bind(user.userId)
    .first<{ password: string }>()

  if (currentPassword) {
    const allowedAttempt = await checkIdentraRateLimit(
      db,
      config.secret,
      ['identra-unlink-password', String(user.userId)],
      10,
    )
    if (!allowedAttempt) {
      throw new IdentraRouteError(
        429,
        'invalid_request',
        'Too many attempts; please wait before trying again',
      )
    }
    if (!credential?.password) {
      throw new IdentraRouteError(
        400,
        'invalid_credentials',
        'Invalid password',
      )
    }
    const ctx = await auth.$context
    const valid = await ctx.password.verify({
      hash: credential.password,
      password: currentPassword,
    })
    if (!valid) {
      throw new IdentraRouteError(
        400,
        'invalid_credentials',
        'Invalid password',
      )
    }
  } else if (!isFresh) {
    throw new IdentraRouteError(
      401,
      'SESSION_IS_NOT_FRESH',
      'Sign in again or confirm your password before unlinking',
    )
  }

  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const runtime = await identraSsoRuntimeConfig(
    db,
    resolveIdentraEncryptionSecret(config, cfEnv),
  )
  if (!runtime.isRuntimeConfigured) {
    throw new IdentraRouteError(400, 'sso_disabled', 'SSO is not enabled')
  }

  const result = await deleteIdentraIdentityLink(
    db,
    config.storageSecret,
    runtime.issuerUrl,
    user.userId,
  )
  if (!result.deleted) {
    if (result.reason === 'last_login_method') {
      throw new IdentraRouteError(
        400,
        'last_login_method',
        'Cannot unlink the last login method',
      )
    }
    throw new IdentraRouteError(
      404,
      'invalid_request',
      'Linked identity not found',
    )
  }

  return { ok: true }
})
