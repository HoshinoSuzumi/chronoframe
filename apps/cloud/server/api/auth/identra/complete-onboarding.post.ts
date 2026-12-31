import {
  IdentraSsoConfigError,
  consumeIdentraPendingOnboarding,
  getIdentraIdentityLinkBySubject,
  getIdentraIdentityLinkByUserId,
  getIdentraRevocationFence,
  getValidIdentraPendingOnboarding,
  identraSsoRuntimeConfig,
  invalidateIdentraPendingOnboardingBySubject,
  updateIdentraIdentityLinkStatus,
  upsertIdentraIdentityLink,
  type IdentraIdentityLinkRecord,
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
  isIdentraGrantRevokedForInitiation,
  loadIdentraConflictUserState,
  mintIdentraPlatformSession,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo,
  verifyOnboardingEmailCode,
} from '../../../utils/identra'
import {
  consumeIdentraPendingOnboardingWithBackupCode,
  getTwoFactorRow,
  prepareIdentraClaimBackupCode,
  verifyIdentraClaimTotp,
  type PreparedClaimBackupCode,
} from '../../../utils/identra-totp'
import { siteManagementBody } from '../../../utils/site-management'

type SecondFactorMethod = 'totp' | 'email' | 'backup'

function assertClaimLinksEligible(
  existingForUser: IdentraIdentityLinkRecord | null,
  existingForSubject: IdentraIdentityLinkRecord | null,
  conflictUserId: number,
  subject: string,
  onboardingSecurityVersion: number,
): void {
  if (existingForUser && existingForUser.subject !== subject) {
    throw new IdentraRouteError(
      409,
      'email_already_bound',
      'Account is already linked to another identity',
    )
  }
  if (!existingForSubject) return
  if (existingForSubject.userId !== conflictUserId) {
    throw new IdentraRouteError(
      409,
      'already_bound_other',
      'Identity is already linked to another account',
    )
  }
  if (existingForSubject.status === 'frozen') {
    throw new IdentraRouteError(403, 'account_frozen', 'Account is frozen')
  }
  if (existingForSubject.status === 'revoked') {
    throw new IdentraRouteError(
      403,
      'account_revoked',
      'Identity link has been revoked',
    )
  }
  if (existingForSubject.lastSecurityVersion > onboardingSecurityVersion) {
    throw new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has been superseded',
    )
  }
}

function mapUpsertConfigError(
  error: IdentraSsoConfigError,
): IdentraRouteError | null {
  if (error.code === 'already_linked') {
    return new IdentraRouteError(
      409,
      'email_already_bound',
      'Account is already linked to another identity',
    )
  }
  if (error.code === 'already_bound_other') {
    return new IdentraRouteError(
      409,
      'already_bound_other',
      'Identity is already linked to another account',
    )
  }
  if (error.code === 'account_frozen') {
    return new IdentraRouteError(403, 'account_frozen', 'Account is frozen')
  }
  if (error.code === 'account_revoked') {
    return new IdentraRouteError(
      403,
      'account_revoked',
      'Identity link has been revoked',
    )
  }
  if (error.code === 'link_state_changed') {
    return new IdentraRouteError(
      410,
      'onboarding_expired',
      'Onboarding session has been superseded',
    )
  }
  return null
}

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
  assertClaimLinksEligible(
    existingForUser,
    existingForSubject,
    conflict.id,
    onboarding.subject,
    onboarding.securityVersion,
  )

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
  let preparedBackupCode: PreparedClaimBackupCode | null = null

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
      if (method === 'totp') {
        const check = await verifyIdentraClaimTotp(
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
      } else {
        const prepared = await prepareIdentraClaimBackupCode(
          db,
          tfRow,
          ctx.secretConfig,
          secondFactorCode,
        )
        if (!prepared.ok) {
          if (prepared.locked) {
            throw new IdentraRouteError(
              429,
              'invalid_two_factor_code',
              'Too many failed verification attempts',
            )
          }
          throw new IdentraRouteError(
            400,
            'invalid_two_factor_code',
            'Invalid two-factor verification code',
          )
        }
        preparedBackupCode = prepared
      }
    }
  }

  // 3. Re-check link eligibility, atomically consume onboarding token (+ backup code if used),
  //    invalidate sibling pending claims, conditionally upsert link, and mint session.
  const [commitForUser, commitForSubject, preCommitFence] = await Promise.all([
    getIdentraIdentityLinkByUserId(db, onboarding.issuer, conflict.id),
    getIdentraIdentityLinkBySubject(db, onboarding.issuer, onboarding.subject),
    getIdentraRevocationFence(db, onboarding.issuer, onboarding.subject),
  ])
  assertClaimLinksEligible(
    commitForUser,
    commitForSubject,
    conflict.id,
    onboarding.subject,
    onboarding.securityVersion,
  )
  const onboardingInitiatedAt = onboarding.initiatedAt ?? onboarding.createdAt
  if (
    isIdentraGrantRevokedForInitiation(
      preCommitFence.grantRevokedAtMs,
      onboardingInitiatedAt,
    )
  ) {
    throw new IdentraRouteError(
      403,
      'account_revoked',
      'Identity link has been revoked',
    )
  }

  let consumed = onboarding
  if (preparedBackupCode) {
    const atomicResult = await consumeIdentraPendingOnboardingWithBackupCode(
      db,
      {
        token,
        issuer: onboarding.issuer,
        subject: onboarding.subject,
        conflictUserId: conflict.id,
        securityVersion: onboarding.securityVersion,
        backupRowId: preparedBackupCode.rowId,
        previousBackupCodes: preparedBackupCode.previousBackupCodes,
        nextBackupCodes: preparedBackupCode.nextBackupCodes,
      },
    )
    if (!atomicResult.ok) {
      const [latestForUser, latestForSubject, stillValid] = await Promise.all([
        getIdentraIdentityLinkByUserId(db, onboarding.issuer, conflict.id),
        getIdentraIdentityLinkBySubject(
          db,
          onboarding.issuer,
          onboarding.subject,
        ),
        getValidIdentraPendingOnboarding(db, token),
      ])
      assertClaimLinksEligible(
        latestForUser,
        latestForSubject,
        conflict.id,
        onboarding.subject,
        onboarding.securityVersion,
      )
      if (!stillValid) {
        throw new IdentraRouteError(
          410,
          'onboarding_expired',
          'Onboarding session has expired',
        )
      }
      throw new IdentraRouteError(
        400,
        'invalid_two_factor_code',
        'Invalid two-factor verification code',
      )
    }
  } else {
    const tokenConsumed = await consumeIdentraPendingOnboarding(db, token)
    if (!tokenConsumed || !tokenConsumed.conflictUserId) {
      throw new IdentraRouteError(
        410,
        'onboarding_expired',
        'Onboarding session has expired',
      )
    }
    consumed = tokenConsumed
  }

  await clearOnboardingEmailCodes(db, token)
  await invalidateIdentraPendingOnboardingBySubject(
    db,
    consumed.issuer,
    consumed.subject,
    { excludeToken: token },
  )

  const expectedExisting = commitForSubject
    ? {
        status: commitForSubject.status,
        lastSecurityVersion: commitForSubject.lastSecurityVersion,
      }
    : null
  const consumedInitiatedAt = consumed.initiatedAt ?? consumed.createdAt

  try {
    await upsertIdentraIdentityLink(db, {
      issuer: consumed.issuer,
      subject: consumed.subject,
      userId: consumed.conflictUserId!,
      externalEmail: consumed.externalEmail,
      externalEmailVerified: consumed.externalEmailVerified,
      externalName: consumed.externalName,
      externalAvatarUrl: consumed.externalAvatarUrl,
      status: 'active',
      lastSecurityVersion: consumed.securityVersion,
      expectedExisting,
    })
  } catch (error) {
    if (error instanceof IdentraSsoConfigError) {
      if (error.code === 'link_state_changed') {
        const [latestForUser, latestForSubject] = await Promise.all([
          getIdentraIdentityLinkByUserId(
            db,
            consumed.issuer,
            consumed.conflictUserId!,
          ),
          getIdentraIdentityLinkBySubject(
            db,
            consumed.issuer,
            consumed.subject,
          ),
        ])
        assertClaimLinksEligible(
          latestForUser,
          latestForSubject,
          consumed.conflictUserId!,
          consumed.subject,
          consumed.securityVersion,
        )
        const idempotentEligible =
          latestForSubject !== null &&
          latestForSubject.userId === consumed.conflictUserId! &&
          latestForSubject.subject === consumed.subject &&
          latestForSubject.status === 'active' &&
          latestForSubject.lastSecurityVersion <= consumed.securityVersion
        if (!idempotentEligible) {
          throw new IdentraRouteError(
            410,
            'onboarding_expired',
            'Onboarding session has been superseded',
          )
        }
        if (latestForSubject.lastSecurityVersion < consumed.securityVersion) {
          try {
            await upsertIdentraIdentityLink(db, {
              issuer: consumed.issuer,
              subject: consumed.subject,
              userId: consumed.conflictUserId!,
              externalEmail: consumed.externalEmail,
              externalEmailVerified: consumed.externalEmailVerified,
              externalName: consumed.externalName,
              externalAvatarUrl: consumed.externalAvatarUrl,
              status: 'active',
              lastSecurityVersion: consumed.securityVersion,
              expectedExisting: {
                status: latestForSubject.status,
                lastSecurityVersion: latestForSubject.lastSecurityVersion,
              },
            })
          } catch (retryError) {
            if (retryError instanceof IdentraSsoConfigError) {
              const mapped = mapUpsertConfigError(retryError)
              if (mapped) throw mapped
            }
            throw retryError
          }
        }
      } else {
        const mapped = mapUpsertConfigError(error)
        if (mapped) throw mapped
        throw error
      }
    } else {
      throw error
    }
  }

  const postCommitFence = await getIdentraRevocationFence(
    db,
    consumed.issuer,
    consumed.subject,
  )
  if (
    isIdentraGrantRevokedForInitiation(
      postCommitFence.grantRevokedAtMs,
      consumedInitiatedAt,
    )
  ) {
    await updateIdentraIdentityLinkStatus(db, {
      issuer: consumed.issuer,
      subject: consumed.subject,
      status: 'revoked',
      expectedStatus: 'active',
    }).catch(() => undefined)
    throw new IdentraRouteError(
      403,
      'account_revoked',
      'Identity link has been revoked',
    )
  }

  await mintIdentraPlatformSession(event, auth, db, {
    userId: consumed.conflictUserId!,
    issuer: consumed.issuer,
    subject: consumed.subject,
    identraSid: consumed.identraSid,
    authTime: consumed.authTime,
    initiatedAt: consumedInitiatedAt,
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
