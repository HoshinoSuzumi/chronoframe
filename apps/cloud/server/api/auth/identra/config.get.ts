import {
  IDENTRA_DEFAULT_BUTTON_LABEL,
  type IdentraSsoPublicConfig,
} from '@chronoframe/contracts/identra-sso'
import { identraSsoPublicConfig } from '@chronoframe/platform/identra-sso'
import { defineEventHandler, setResponseHeader } from 'h3'
import {
  platformDatabase,
  platformRequestURL,
} from '../../../../../shared/platform/runtime'
import { resolveIdentraEncryptionSecret } from '../../../utils/identra'

const DISABLED_CONFIG: IdentraSsoPublicConfig = {
  enabled: false,
  mode: 'optional',
  buttonLabel: IDENTRA_DEFAULT_BUTTON_LABEL,
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const config = useRuntimeConfig(event).platform
  if (
    platformRequestURL(event).origin !== config.portalOrigin ||
    !event.context.cloudflare?.env?.DB
  ) {
    return { ...DISABLED_CONFIG }
  }
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  return identraSsoPublicConfig(
    platformDatabase(event),
    resolveIdentraEncryptionSecret(config, cfEnv),
  )
})
