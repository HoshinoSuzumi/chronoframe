import {
  resolveIdentraExternalAvatarUrl,
  shouldAllowInsecureIdentraRequests,
} from '@chronoframe/contracts/identra-sso'
import {
  getIdentraIdentityLinkByUserId,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { requirePlatformSession } from '../../../../../shared/platform/context'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../shared/platform/runtime'
import {
  IdentraRouteError,
  defineIdentraHandler,
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
  resolveIdentraFetch,
} from '../../../utils/identra'
import {
  IdentraAvatarError,
  fetchAndValidateIdentraAvatar,
} from '../../../utils/identra-avatar'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin, true)
  const session = await requirePlatformSession(event, config)
  const db = platformDatabase(event)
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

  const link = await getIdentraIdentityLinkByUserId(
    db,
    runtime.issuerUrl,
    session.userId,
  )
  if (!link || link.status !== 'active') {
    throw new IdentraRouteError(
      404,
      'invalid_request',
      'No active linked identity found',
    )
  }

  const avatarUrl = resolveIdentraExternalAvatarUrl(
    link.issuer,
    link.subject,
    link.externalAvatarUrl,
  )
  if (!avatarUrl) {
    throw new IdentraRouteError(
      400,
      'invalid_request',
      'No external avatar available to sync',
    )
  }

  const allowInsecureRequests = shouldAllowInsecureIdentraRequests(
    [runtime.issuerUrl],
    resolveIdentraAllowInsecure(config, cfEnv),
  )
  const resolved = resolveIdentraFetch(cfEnv)
  const isSameIssuerOrigin = (() => {
    try {
      return new URL(avatarUrl).origin === new URL(runtime.issuerUrl).origin
    } catch {
      return false
    }
  })()
  // Only route same-origin Identra URLs through a Cloudflare Service Binding; external URLs use global fetch (or test fetch).
  const customFetch =
    isSameIssuerOrigin || resolved.bindingKey === null
      ? resolved.fetchFn
      : undefined
  const fetchFn: typeof globalThis.fetch =
    customFetch && customFetch !== globalThis.fetch
      ? (input, init) => customFetch(input, init)
      : (input, init) => globalThis.fetch(input, init)

  let image: string
  try {
    image = await fetchAndValidateIdentraAvatar({
      avatarUrl,
      issuerUrl: runtime.issuerUrl,
      allowInsecureRequests,
      fetchFn,
    })
  } catch (error) {
    if (error instanceof IdentraAvatarError) {
      throw new IdentraRouteError(
        error.statusCode,
        'invalid_request',
        error.message,
      )
    }
    throw new IdentraRouteError(502, 'invalid_request', 'Avatar sync failed')
  }

  const updated = await db
    .prepare(
      'UPDATE platform_users SET image=?,updated_at=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM platform_account_deletions WHERE user_id=platform_users.id) RETURNING id,image',
    )
    .bind(image, Date.now(), session.userId)
    .first<{ id: number; image: string | null }>()
  if (!updated) {
    throw new IdentraRouteError(404, 'account_deleted', 'Account not found')
  }

  return { ok: true, image: updated.image }
})
