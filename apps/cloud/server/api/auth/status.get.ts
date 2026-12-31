import { socialLoginProviders } from '../../../../../packages/platform/src/social-login'
import { identraSsoPublicConfig } from '@chronoframe/platform/identra-sso'
import {
  IDENTRA_DEFAULT_BUTTON_LABEL,
  type IdentraSsoPublicConfig,
} from '@chronoframe/contracts/identra-sso'
import { setResponseHeader } from 'h3'
import { platformEmailReady } from '../../../../shared/platform/email'
import {
  platformRequestURL,
  platformDatabase,
} from '../../../../shared/platform/runtime'
import { resolveIdentraEncryptionSecret } from '../../utils/identra'

const DISABLED_IDENTRA_SSO: IdentraSsoPublicConfig = {
  enabled: false,
  mode: 'optional',
  buttonLabel: IDENTRA_DEFAULT_BUTTON_LABEL,
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const config = useRuntimeConfig(event).platform
  const origin = platformRequestURL(event).origin
  const configured =
    origin === config.portalOrigin &&
    config.secret.length >= 32 &&
    !!event.context.cloudflare?.env?.DB
  if (!configured)
    return {
      enabled: false,
      emailEnabled: false,
      providers: [] as string[],
      identraSso: { ...DISABLED_IDENTRA_SSO },
    }
  try {
    const db = platformDatabase(event)
    await db.prepare('SELECT id FROM platform_auth_sessions LIMIT 1').first()
    const [providers, identraSso] = await Promise.all([
      socialLoginProviders(db, config.storageSecret),
      identraSsoPublicConfig(
        db,
        resolveIdentraEncryptionSecret(
          config,
          event.context.cloudflare?.env as Record<string, unknown> | undefined,
        ),
      ),
    ])
    return {
      enabled: true,
      emailEnabled: platformEmailReady(
        event.context.cloudflare?.env?.EMAIL,
        'verify@noreply.chronoframe.art',
      ),
      providers: Object.keys(providers),
      identraSso,
    }
  } catch {
    return {
      enabled: false,
      emailEnabled: false,
      providers: [] as string[],
      identraSso: { ...DISABLED_IDENTRA_SSO },
    }
  }
})
