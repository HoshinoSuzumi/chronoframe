import { resolveIdentraExternalAvatarUrl } from '@chronoframe/contracts/identra-sso'
import {
  getValidIdentraPendingOnboarding,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { getRouterParam } from 'h3'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../../shared/platform/runtime'
import {
  IdentraRouteError,
  defineIdentraHandler,
  loadIdentraConflictUserState,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo,
} from '../../../../utils/identra'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin)
  const token = getRouterParam(event, 'token')?.trim() || ''
  if (!token || token.length > 128) {
    throw new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has expired',
    )
  }

  const db = platformDatabase(event)
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const runtime = await identraSsoRuntimeConfig(
    db,
    resolveIdentraEncryptionSecret(config, cfEnv),
  )
  if (!runtime.isRuntimeConfigured) {
    throw new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has expired',
    )
  }

  const onboarding = await getValidIdentraPendingOnboarding(db, token)
  if (
    !onboarding ||
    onboarding.issuer !== runtime.issuerUrl ||
    !onboarding.conflictUserId
  ) {
    throw new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has expired',
    )
  }

  const conflict = await loadIdentraConflictUserState(
    db,
    onboarding.conflictUserId,
  )
  if (!conflict || conflict.deleted || conflict.suspended) {
    throw new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has expired',
    )
  }

  return {
    mode: onboarding.mode,
    buttonLabel: runtime.buttonLabel,
    externalEmail: onboarding.externalEmail,
    externalEmailVerified: onboarding.externalEmailVerified,
    externalName: onboarding.externalName,
    externalAvatarUrl: resolveIdentraExternalAvatarUrl(
      onboarding.issuer,
      onboarding.subject,
      onboarding.externalAvatarUrl,
    ),
    existingEmail: conflict.email,
    hasPassword: conflict.hasPassword,
    twoFactorEnabled: conflict.hasTotp,
    emailTwoFactorEnabled: conflict.hasEmailTwoFactor,
    preferredTwoFactorMethod: conflict.preferredTwoFactorMethod,
    returnTo: sanitizeIdentraReturnTo(
      onboarding.returnTo,
      config.portalOrigin,
      '/workspace',
    ),
    expiresAt: onboarding.expiresAt,
  }
})
