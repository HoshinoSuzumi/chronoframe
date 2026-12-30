import { setResponseHeader } from 'h3'
import {
  definePlatformHandler,
  platformDatabase,
  platformPortalOrigin,
} from '../../../../shared/platform/runtime'
import { requirePlatformSession } from '../../../../shared/platform/context'
import { accountConnections } from '../../../../../packages/platform/src/account-connections'
export default definePlatformHandler(async (event) => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin)
  const session = await requirePlatformSession(event, config)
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
  return accountConnections(
    platformDatabase(event),
    config.storageSecret,
    session.userId,
    identraKey,
  )
})
