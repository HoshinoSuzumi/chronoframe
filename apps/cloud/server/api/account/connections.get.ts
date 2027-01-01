import { setResponseHeader } from 'h3'
import {
  definePlatformHandler,
  platformDatabase,
  platformPortalOrigin,
} from '../../../../shared/platform/runtime'
import { requirePlatformSession } from '../../../../shared/platform/context'
import { accountConnections } from '../../../../../packages/platform/src/account-connections'
import { resolveIdentraEncryptionSecret } from '../../utils/identra'
export default definePlatformHandler(async (event) => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin)
  const session = await requirePlatformSession(event, config)
  const cfEnv = event.context?.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const identraKey = resolveIdentraEncryptionSecret(config, cfEnv)
  return accountConnections(
    platformDatabase(event),
    config.storageSecret,
    session.userId,
    identraKey,
  )
})
