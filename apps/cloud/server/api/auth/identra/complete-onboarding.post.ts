import {
  IdentraSsoConfigError,
  consumeIdentraPendingOnboarding,
  getIdentraIdentityLinkBySubject,
  getIdentraIdentityLinkByUserId,
  getValidIdentraPendingOnboarding,
  identraSsoRuntimeConfig,
  upsertIdentraIdentityLink,
} from '@chronoframe/platform/identra-sso'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../shared/platform/runtime'
import { cloudAccount } from '../../../utils/cloud-account'
import {
  IdentraRouteError,
  checkIdentraRateLimit,
  clearOnboardingEmailCodes,
  defineIdentraHandler,
  loadIdentraConflictUserState,
  mintIdentraPlatformSession,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo,
  verifyOnboardingEmailCode,
} from '../../../utils/identra'
import {
  getTwoFactorRow,
  verifyIdentraClaimBackupCode,
  verifyIdentraClaimTotp,
} from '../../../utils/identra-totp'
import { siteManagementBody } from '../../../utils/site-management'

type SecondFactorMethod = 'totp' | 'email' | 'backup'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin, true)
  const body = await siteManagementBody(event, 4096)

  const token = typeof body.token === 'string' ? body.token.trim() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const emailCode =
    typeof body.emailCode === 'string' ? body.emailCode.trim() : ''
  const rawMethod = body.secondFactorMethod
  const secondFactorCode =
    typeof body.secondFactorCode === 'string'
      ? body.secondFactorCode.trim()
      : ''

  if (
    !token ||
    token.length > 128 ||
    password.length > 128 ||
    emailCode.length > 16 ||
    secondFactorCode.length > 64 ||
    (rawMethod !== undefined &&
      rawMethod !== 'totp' &&
      rawMethod !== 'email' &&
      rawMethod !== 'backup')
  ) {
    throw new IdentraRouteError(
      400,
      'invalid_request',
      'Invalid onboarding payload',
    )
  }
  const requestedMethod = rawMethod as SecondFactorMethod | undefined

  const db = platformDatabase(event)
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const encryptionSecret = resolveIdentraEncryptionSecret(config, cfEnv)
  const runtime = await identraSsoRuntimeConfig(db, encryptionSecret)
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

  const [existingForUser, existingForSubject] = await Promise.all([
    getIdentraIdentityLinkByUserId(db, onboarding.issuer, conflict.id),
    getIdentraIdentityLinkBySubject(db, onboarding.issuer, onboarding.subject),
  ])
  if (existingForUser && existingForUser.subject !== onboarding.subject) {
    throw new IdentraRouteError(
      409,
      'email_already_bound',
      'Account is already linked to another identity',
    )
  }
  if (existingForSubject && existingForSubject.userId !== conflict.id) {
    throw new IdentraRouteError(
      409,
      'already_bound_other',
      'Identity is already linked to another account',
    )
  }

  const [tokenAllowed, userAllowed] = await Promise.all([
    checkIdentraRateLimit(
      db,
      config.secret,
      ['identra-onboarding-complete', token],
      15,
    ),
    checkIdentraRateLimit(
      db,
      config.secret,
      ['identra-onboarding-complete-user', String(conflict.id)],
      15,
    ),
  ])
  if (!tokenAllowed || !userAllowed) {
    throw new IdentraRouteError(
      429,
      'invalid_request',
      'Too many attempts; please wait before trying again',
    )
  }

  const auth = await cloudAccount(event)
  const ctx = await auth.$context

  // 1. Primary ownership verification.
  if (conflict.hasPassword) {
    if (!password || !conflict.passwordHash) {
      throw new IdentraRouteError(
        400,
        'invalid_credentials',
        'Invalid email or password',
      )
    }
    const validPassword = await ctx.password.verify({
      hash: conflict.passwordHash,
      password,
    })
    if (!validPassword) {
      throw new IdentraRouteError(
        400,
        'invalid_credentials',
        'Invalid email or password',
      )
    }
  } else {
    if (!emailCode) {
      throw new IdentraRouteError(
        400,
        'email_code_required',
        'Email verification code required',
      )
    }
    const validEmailCode = await verifyOnboardingEmailCode(
      db,
      config.secret,
      token,
      'claim_email',
      emailCode,
      { consume: false },
    )
    if (!validEmailCode) {
      throw new IdentraRouteError(
        400,
        'invalid_email_code',
        'Invalid or expired verification code',
      )
    }
  }

  // 2. Second factor verification (never allow the same email OTP to count twice).
  const emailSecondFactorAllowed =
    conflict.hasPassword && conflict.hasEmailTwoFactor
  const requiresSecondFactor = conflict.hasTotp || emailSecondFactorAllowed

  if (requiresSecondFactor) {
    if (!secondFactorCode) {
      throw new IdentraRouteError(
        400,
        'two_factor_required',
        'Two-factor verification code required',
      )
    }

    let method: SecondFactorMethod | null = requestedMethod ?? null
    if (!method) {
      if (conflict.hasTotp && /^[0-9]{6}$/.test(secondFactorCode)) {
        method = 'totp'
      } else if (
        emailSecondFactorAllowed &&
        /^[0-9]{6}$/.test(secondFactorCode)
      ) {
        method = 'email'
      } else if (conflict.hasRecoveryCodes) {
        method = 'backup'
      }
    }

    if (
      !method ||
      (method === 'totp' && !conflict.hasTotp) ||
      (method === 'email' && !emailSecondFactorAllowed) ||
      (method === 'backup' && !conflict.hasRecoveryCodes)
    ) {
      throw new IdentraRouteError(
        400,
        'invalid_two_factor_code',
        'Invalid two-factor verification method or code',
      )
    }

    if (method === 'email') {
      const valid2faEmail = await verifyOnboardingEmailCode(
        db,
        config.secret,
        token,
        'email_2fa',
        secondFactorCode,
        { consume: false },
      )
      if (!valid2faEmail) {
        throw new IdentraRouteError(
          400,
          'invalid_two_factor_code',
          'Invalid or expired two-factor code',
        )
      }
    } else {
      const tfRow = await getTwoFactorRow(db, conflict.id)
      if (!tfRow) {
        throw new IdentraRouteError(
          400,
          'invalid_two_factor_code',
          'Two-factor verification unavailable',
        )
      }
      const check =
        method === 'totp'
          ? await verifyIdentraClaimTotp(
              db,
              tfRow,
              ctx.secretConfig,
              secondFactorCode,
            )
          : await verifyIdentraClaimBackupCode(
              db,
              tfRow,
              ctx.secretConfig,
              secondFactorCode,
            )
      if (check.locked) {
        throw new IdentraRouteError(
          429,
          'invalid_two_factor_code',
          'Too many failed verification attempts',
        )
      }
      if (!check.ok) {
        throw new IdentraRouteError(
          400,
          'invalid_two_factor_code',
          'Invalid two-factor verification code',
        )
      }
    }
  }

  // 3. Atomically consume onboarding token, clean up OTPs, create link, and mint session.
  const consumed = await consumeIdentraPendingOnboarding(db, token)
  if (!consumed || !consumed.conflictUserId) {
    throw new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has expired',
    )
  }

  await clearOnboardingEmailCodes(db, token)

  try {
    await upsertIdentraIdentityLink(db, {
      issuer: consumed.issuer,
      subject: consumed.subject,
      userId: consumed.conflictUserId,
      externalEmail: consumed.externalEmail,
      externalEmailVerified: consumed.externalEmailVerified,
      externalName: consumed.externalName,
      externalAvatarUrl: consumed.externalAvatarUrl,
      status: 'active',
      lastSecurityVersion: consumed.securityVersion,
    })
  } catch (error) {
    if (error instanceof IdentraSsoConfigError) {
      if (error.code === 'already_linked') {
        throw new IdentraRouteError(
          409,
          'email_already_bound',
          'Account is already linked to another identity',
        )
      }
      if (error.code === 'already_bound_other') {
        throw new IdentraRouteError(
          409,
          'already_bound_other',
          'Identity is already linked to another account',
        )
      }
    }
    throw error
  }

  await mintIdentraPlatformSession(event, auth, db, {
    userId: consumed.conflictUserId,
    issuer: consumed.issuer,
    subject: consumed.subject,
    identraSid: consumed.identraSid,
    authTime: consumed.authTime,
    acr: consumed.acr,
    amr: consumed.amr,
    securityVersion: consumed.securityVersion,
    idTokenHintEnc: consumed.idTokenHintEnc,
    encryptionSecret,
  })

  return {
    ok: true,
    redirectTo: sanitizeIdentraReturnTo(
      consumed.returnTo,
      config.portalOrigin,
      '/workspace',
    ),
  }
})
