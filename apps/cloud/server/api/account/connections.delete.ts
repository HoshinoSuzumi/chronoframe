import { createError, getRequestHeaders, setResponseHeader } from 'h3'
import {
  definePlatformHandler,
  platformDatabase,
  platformPortalOrigin,
} from '../../../../shared/platform/runtime'
import { requirePlatformSession } from '../../../../shared/platform/context'
import { cloudAccount } from '../../utils/cloud-account'
import { siteManagementBody } from '../../utils/site-management'
import { unlinkLoginAccount } from '../../../../../packages/platform/src/account-connections'
export default definePlatformHandler(async (event) => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin, true)
  const user = await requirePlatformSession(event, config)
  const session = await (
    await cloudAccount(event)
  ).api.getSession({
    headers: new Headers(getRequestHeaders(event) as HeadersInit),
  })
  const createdAt = session
    ? new Date(session.session.createdAt).getTime()
    : NaN
  if (
    !session ||
    Number(session.user.id) !== user.userId ||
    !Number.isFinite(createdAt) ||
    Date.now() - createdAt > 10 * 60_000
  )
    throw createError({
      statusCode: 401,
      data: { code: 'SESSION_IS_NOT_FRESH' },
    })
  const cfEnv = event.context?.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const configIdentraKey = (config as { identraEncryptionKey?: unknown })
    .identraEncryptionKey
  const procIdentraKey = (
    globalThis as {
      process?: { env?: Record<string, string | undefined> }
    }
  ).process?.env?.NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY
  const identraKey =
    (typeof configIdentraKey === 'string' && configIdentraKey.trim()) ||
    (typeof cfEnv?.NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY === 'string' &&
      cfEnv.NUXT_PLATFORM_IDENTRA_ENCRYPTION_KEY.trim()) ||
    (typeof procIdentraKey === 'string' && procIdentraKey.trim()) ||
    config.storageSecret
  const body = await siteManagementBody(event)
  if (
    !(await unlinkLoginAccount(
      platformDatabase(event),
      config.storageSecret,
      user.userId,
      body.id,
      identraKey,
    ))
  )
    throw createError({
      statusCode: 400,
      data: { code: 'LOGIN_METHOD_REQUIRED' },
    })
  return { success: true }
})
