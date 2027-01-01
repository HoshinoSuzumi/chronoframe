import {
  getValidIdentraPendingOnboarding,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { sendMail } from '../../../../../../../packages/platform/src/mail'
import type { PlatformEmailBinding } from '../../../../../../shared/platform/email'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../../shared/platform/runtime'
import {
  IdentraRouteError,
  checkIdentraRateLimit,
  defineIdentraHandler,
  loadIdentraConflictUserState,
  resolveIdentraEncryptionSecret,
  storeOnboardingEmailCode,
  type OnboardingCodePurpose,
} from '../../../../utils/identra'
import { siteManagementBody } from '../../../../utils/site-management'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin, true)
  const body = await siteManagementBody(event, 4096)

  const token = typeof body.token === 'string' ? body.token.trim() : ''
  const rawPurpose = body.purpose ?? 'claim_email'
  if (
    !token ||
    token.length > 128 ||
    (rawPurpose !== 'claim_email' && rawPurpose !== 'email_2fa')
  ) {
    throw new IdentraRouteError(400, 'invalid_request', 'Invalid code request')
  }
  const purpose: OnboardingCodePurpose = rawPurpose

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
  if (!conflict || conflict.deleted) {
    throw new IdentraRouteError(403, 'account_deleted', 'Account is deleted')
  }
  if (conflict.suspended) {
    throw new IdentraRouteError(
      403,
      'account_suspended',
      'Account is suspended',
    )
  }

  // Enforce strict factor separation: password accounts verify password (not claim_email),
  // and passwordless accounts must never reuse email as a second factor.
  if (purpose === 'claim_email' && conflict.hasPassword) {
    throw new IdentraRouteError(
      400,
      'invalid_request',
      'Password verification is required for this account',
    )
  }
  if (
    purpose === 'email_2fa' &&
    (!conflict.hasPassword || !conflict.hasEmailTwoFactor)
  ) {
    throw new IdentraRouteError(
      400,
      'invalid_request',
      'Email two-factor verification is not available for this sign-in',
    )
  }

  const [emailAllowed, tokenAllowed] = await Promise.all([
    checkIdentraRateLimit(
      db,
      config.secret,
      ['identra-onboarding-send', purpose, conflict.email.toLowerCase()],
      5,
    ),
    checkIdentraRateLimit(
      db,
      config.secret,
      ['identra-onboarding-send-token', purpose, token],
      5,
    ),
  ])
  if (!emailAllowed || !tokenAllowed) {
    throw new IdentraRouteError(
      429,
      'invalid_request',
      'Please wait before requesting another code',
    )
  }

  const emailBinding = event.context.cloudflare?.env?.EMAIL as
    | PlatformEmailBinding
    | undefined
  if (!emailBinding?.send) {
    throw new IdentraRouteError(
      503,
      'invalid_request',
      'Email delivery unavailable',
    )
  }

  const code = await storeOnboardingEmailCode(db, config.secret, token, purpose)
  if (purpose === 'claim_email') {
    await sendMail(
      db,
      emailBinding,
      'verification',
      conflict.email,
      {
        code,
        purpose: 'confirm ownership of your account',
        minutes: '10',
      },
      undefined,
      config.emailFrom,
    )
  } else {
    await sendMail(
      db,
      emailBinding,
      'second-factor',
      conflict.email,
      {
        code,
        minutes: '10',
      },
      undefined,
      config.emailFrom,
    )
  }

  return { ok: true }
})
