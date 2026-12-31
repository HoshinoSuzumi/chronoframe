import { IdentraAssuranceError, IdentraOidcError } from '@uniiem/identra/errors'
import type { IdentraUserInfo, LoginTransaction } from '@uniiem/identra/oidc'
import {
  identraSecretCipher,
  identraSsoEndpoints,
  resolveIdentraExternalAvatarUrl,
  type IdentraErrorCode,
} from '@chronoframe/contracts/identra-sso'
import {
  IdentraSsoConfigError,
  consumeIdentraAuthTx,
  createIdentraPendingOnboarding,
  getIdentraIdentityLinkBySubject,
  getIdentraIdentityLinkByUserId,
  getIdentraRevocationFence,
  healGrantRevokedIdentraIdentityLink,
  identraSsoRuntimeConfig,
  updateIdentraIdentityLinkProfile,
  upsertIdentraIdentityLink,
} from '@chronoframe/platform/identra-sso'
import {
  defineEventHandler,
  getCookie,
  sendRedirect,
  setResponseHeader,
} from 'h3'
import {
  platformDatabase,
  platformPortalOrigin,
  platformRequestURL,
  platformSession,
} from '../../../../../shared/platform/runtime'
import { cloudAccount } from '../../../utils/cloud-account'
import {
  IDENTRA_TX_BINDING_COOKIE,
  IdentraRouteError,
  appendQueryBeforeHash,
  buildIdentraSigninErrorRedirect,
  clearIdentraTxBindingCookie,
  createIdentraPlatformUser,
  getIdentraClient,
  isIdentraGrantRevokedForInitiation,
  loadIdentraConflictUserState,
  mintIdentraPlatformSession,
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo,
  verifyIdentraTxBinding,
} from '../../../utils/identra'

const ONBOARDING_TTL_MS = 15 * 60_000

function mapCallbackErrorCode(error: unknown): IdentraErrorCode {
  if (error instanceof IdentraAssuranceError) {
    if (error.code === 'EMAIL_NOT_VERIFIED') return 'email_not_verified'
    if (error.code === 'MFA_REQUIRED') return 'mfa_required'
    return 'callback_failed'
  }
  if (error instanceof IdentraOidcError) {
    if (error.code === 'TRANSACTION_EXPIRED') return 'transaction_expired'
    return 'callback_failed'
  }
  if (error instanceof IdentraSsoConfigError) {
    if (
      error.code === 'account_frozen' ||
      error.code === 'account_revoked' ||
      error.code === 'already_bound_other' ||
      error.code === 'already_linked'
    ) {
      return error.code
    }
  }
  if (error instanceof IdentraRouteError) {
    if (
      error.code === 'account_suspended' ||
      error.code === 'account_deleted' ||
      error.code === 'account_frozen' ||
      error.code === 'account_revoked'
    ) {
      return error.code
    }
  }
  return 'callback_failed'
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin)
  const db = platformDatabase(event)
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const encryptionSecret = resolveIdentraEncryptionSecret(config, cfEnv)
  const runtime = await identraSsoRuntimeConfig(db, encryptionSecret)
  if (!runtime.isRuntimeConfigured) {
    return sendRedirect(event, '/signin?identra_error=sso_disabled', 302)
  }

  const searchParams = platformRequestURL(event).searchParams
  const state = searchParams.get('state')?.trim() || ''
  if (!state) {
    return sendRedirect(event, '/signin?identra_error=invalid_request', 302)
  }

  const txBindingSecret = config.secret?.trim() || encryptionSecret
  const binding = await verifyIdentraTxBinding(
    txBindingSecret,
    getCookie(event, IDENTRA_TX_BINDING_COOKIE),
    state,
  )
  if (binding.status !== 'valid') {
    if (binding.status === 'invalid') {
      clearIdentraTxBindingCookie(event)
    }
    return sendRedirect(event, '/signin?identra_error=invalid_request', 302)
  }
  clearIdentraTxBindingCookie(event)

  const tx = await consumeIdentraAuthTx(db, state)
  if (!tx || tx.purpose !== binding.purpose) {
    return sendRedirect(event, '/signin?identra_error=transaction_expired', 302)
  }

  const defaultReturnTo =
    tx.purpose === 'link' ? '/account#security' : '/workspace'
  const returnTo = sanitizeIdentraReturnTo(
    tx.returnTo,
    config.portalOrigin,
    defaultReturnTo,
  )
  const redirectError = (code: IdentraErrorCode) =>
    tx.purpose === 'link'
      ? sendRedirect(
          event,
          appendQueryBeforeHash(returnTo, 'identra_error', code),
          302,
        )
      : sendRedirect(
          event,
          buildIdentraSigninErrorRedirect(code, returnTo),
          302,
        )

  const { redirectUri } = identraSsoEndpoints(config.portalOrigin)
  const transaction: LoginTransaction = {
    state: tx.state,
    nonce: tx.nonce,
    codeVerifier: tx.codeVerifier,
    redirectUri,
    createdAt: Math.floor(Date.parse(tx.createdAt) / 1000),
    expiresAt: Math.floor(Date.parse(tx.expiresAt) / 1000),
    returnTo,
  }

  let client
  let exchangeResult
  try {
    client = await getIdentraClient(runtime, {
      portalOrigin: config.portalOrigin,
      allowInsecureEnv: resolveIdentraAllowInsecure(config, cfEnv),
      cfEnv,
    })
    exchangeResult = await client.exchangeCallback({
      transaction,
      callbackParams: searchParams,
      assurancePolicy: { requireEmailVerified: true },
    })
  } catch (error) {
    return redirectError(mapCallbackErrorCode(error))
  }

  const { identity, tokens } = exchangeResult
  let userInfo: IdentraUserInfo | undefined
  if (
    (!identity.email || !identity.name || !identity.picture) &&
    tokens.accessToken
  ) {
    try {
      userInfo = await client.fetchUserInfo(
        tokens.accessToken,
        identity.subject,
      )
    } catch {
      // Non-fatal fallback; ID Token claims remain authoritative.
    }
  }

  const issuer = runtime.issuerUrl
  const subject = identity.subject
  const externalEmail =
    (identity.email ?? userInfo?.email ?? '').trim().toLowerCase() || null
  const externalEmailVerified =
    identity.emailVerified === true || userInfo?.emailVerified === true
  const externalName = (identity.name ?? userInfo?.name ?? '').trim() || null
  const externalAvatarUrl = resolveIdentraExternalAvatarUrl(
    issuer,
    subject,
    identity.picture ?? userInfo?.picture ?? null,
  )
  const securityVersion =
    identity.securityVersion ?? userInfo?.securityVersion ?? 0
  const idTokenHint = tokens.idToken ?? null

  if (tx.purpose === 'link') {
    const currentSession = await platformSession(event, config.secret)
    if (
      !currentSession ||
      !tx.initiatorUserId ||
      currentSession.userId !== tx.initiatorUserId
    ) {
      return redirectError('session_mismatch')
    }

    const existingBySub = await getIdentraIdentityLinkBySubject(
      db,
      issuer,
      subject,
    )
    if (existingBySub) {
      if (existingBySub.userId !== currentSession.userId) {
        return redirectError('already_bound_other')
      }
      if (existingBySub.status === 'frozen') {
        return redirectError('account_frozen')
      }
    }

    const existingByUser = await getIdentraIdentityLinkByUserId(
      db,
      issuer,
      currentSession.userId,
    )
    if (existingByUser) {
      if (existingByUser.subject !== subject) {
        return redirectError('already_linked')
      }
      if (existingByUser.status === 'frozen') {
        return redirectError('account_frozen')
      }
    }

    const preLinkFence = await getIdentraRevocationFence(db, issuer, subject)
    if (
      isIdentraGrantRevokedForInitiation(
        preLinkFence.grantRevokedAtMs,
        tx.createdAt,
      )
    ) {
      return redirectError('account_revoked')
    }

    try {
      await upsertIdentraIdentityLink(db, {
        issuer,
        subject,
        userId: currentSession.userId,
        externalEmail,
        externalEmailVerified,
        externalName,
        externalAvatarUrl,
        status: 'active',
        lastSecurityVersion: securityVersion,
        expectedExisting: existingBySub
          ? {
              status: existingBySub.status,
              lastSecurityVersion: existingBySub.lastSecurityVersion,
            }
          : null,
        grantFenceInitiatedAt: tx.createdAt,
      })
    } catch (error) {
      if (error instanceof IdentraSsoConfigError) {
        if (error.code === 'already_bound_other') {
          return redirectError('already_bound_other')
        }
        if (error.code === 'already_linked') {
          return redirectError('already_linked')
        }
        if (error.code === 'account_frozen') {
          return redirectError('account_frozen')
        }
        if (error.code === 'account_revoked') {
          return redirectError('account_revoked')
        }
      }
      return redirectError('callback_failed')
    }

    return sendRedirect(
      event,
      appendQueryBeforeHash(returnTo, 'identra', 'linked'),
      302,
    )
  }

  // Login purpose: check existing `(issuer, subject)` binding first.
  const existingLink = await getIdentraIdentityLinkBySubject(
    db,
    issuer,
    subject,
  )
  if (existingLink) {
    if (existingLink.status === 'frozen') {
      return redirectError('account_frozen')
    }

    const preExistingLoginFence = await getIdentraRevocationFence(
      db,
      issuer,
      subject,
      identity.sessionId ?? null,
    )
    if (
      isIdentraGrantRevokedForInitiation(
        preExistingLoginFence.grantRevokedAtMs,
        tx.createdAt,
      )
    ) {
      return redirectError('account_revoked')
    }
    if (
      existingLink.status === 'revoked' &&
      preExistingLoginFence.grantRevokedAtMs === null
    ) {
      return redirectError('account_revoked')
    }

    const userState = await loadIdentraConflictUserState(
      db,
      existingLink.userId,
    )
    if (!userState || userState.deleted) {
      return redirectError('account_deleted')
    }
    if (userState.suspended) {
      return redirectError('account_suspended')
    }

    if (existingLink.status === 'revoked') {
      // Only consider healing a `revoked` link that has a persisted `fence:grant`
      // marker (from the pre-fix `grant.revoked` handler) after confirming with
      // Identra's live revocation endpoint that the subject is neither deleted,
      // pending deletion, nor frozen at a version >= the stored link version.
      let liveSubjectState:
        | Awaited<ReturnType<typeof client.checkRevocation>>['subjects'][number]
        | undefined
      try {
        const revCheck = await client.checkRevocation({
          subjects: [subject],
        })
        liveSubjectState = revCheck.subjects.find(
          (item) => item.sub === subject,
        )
      } catch {
        return redirectError('account_revoked')
      }
      if (
        !liveSubjectState ||
        liveSubjectState.securityVersion < existingLink.lastSecurityVersion
      ) {
        return redirectError('account_revoked')
      }
      if (liveSubjectState.deletionRequested) {
        return redirectError('account_revoked')
      }
      if (liveSubjectState.frozen) {
        const markedFrozen = await healGrantRevokedIdentraIdentityLink(db, {
          issuer,
          subject,
          status: 'frozen',
          securityVersion: liveSubjectState.securityVersion,
          expectedSecurityVersion: existingLink.lastSecurityVersion,
        })
        if (markedFrozen) {
          return redirectError('account_frozen')
        }
        const latestLink = await getIdentraIdentityLinkBySubject(
          db,
          issuer,
          subject,
        )
        return redirectError(
          latestLink?.status === 'frozen'
            ? 'account_frozen'
            : 'account_revoked',
        )
      }
      const liveRevokedBeforeMs = liveSubjectState.revokedBefore
        ? Date.parse(liveSubjectState.revokedBefore)
        : Number.NaN
      if (
        Number.isFinite(liveRevokedBeforeMs) &&
        isIdentraGrantRevokedForInitiation(liveRevokedBeforeMs, tx.createdAt)
      ) {
        return redirectError('account_revoked')
      }
      const healed = await healGrantRevokedIdentraIdentityLink(db, {
        issuer,
        subject,
        status: 'active',
        securityVersion: Math.max(
          securityVersion,
          liveSubjectState.securityVersion,
        ),
        expectedSecurityVersion: existingLink.lastSecurityVersion,
        grantFenceInitiatedAt: tx.createdAt,
      })
      if (!healed) {
        return redirectError('account_revoked')
      }
    }

    await updateIdentraIdentityLinkProfile(db, {
      issuer,
      subject,
      ...(externalEmail ? { externalEmail } : {}),
      externalEmailVerified,
      ...(externalName ? { externalName } : {}),
      ...(externalAvatarUrl ? { externalAvatarUrl } : {}),
      lastSecurityVersion: securityVersion,
    })

    try {
      await mintIdentraPlatformSession(event, await cloudAccount(event), db, {
        userId: existingLink.userId,
        issuer,
        subject,
        identraSid: identity.sessionId ?? null,
        authTime: identity.authTime ?? null,
        issuedAt: identity.issuedAt,
        initiatedAt: tx.createdAt,
        acr: identity.acr ?? null,
        amr: identity.amr,
        securityVersion,
        idTokenHint,
        encryptionSecret,
      })
    } catch (error) {
      return redirectError(mapCallbackErrorCode(error))
    }

    return sendRedirect(event, returnTo, 302)
  }

  // Unbound `(issuer, subject)` — reject pre-revocation grant authorizations before
  // creating users/pending claims, require email, and NEVER auto-merge on email collision.
  const preProvisionFence = await getIdentraRevocationFence(
    db,
    issuer,
    subject,
    identity.sessionId ?? null,
  )
  if (
    isIdentraGrantRevokedForInitiation(
      preProvisionFence.grantRevokedAtMs,
      tx.createdAt,
    )
  ) {
    return redirectError('account_revoked')
  }

  if (!externalEmail) {
    return redirectError('missing_email')
  }

  const routeToClaimOnboarding = async (conflictUserId: number) => {
    const conflictState = await loadIdentraConflictUserState(db, conflictUserId)
    if (!conflictState || conflictState.deleted) {
      return redirectError('account_deleted')
    }
    if (conflictState.suspended) {
      return redirectError('account_suspended')
    }

    const existingForConflict = await getIdentraIdentityLinkByUserId(
      db,
      issuer,
      conflictUserId,
    )
    if (existingForConflict && existingForConflict.subject !== subject) {
      return redirectError('email_already_bound')
    }

    let idTokenHintEnc = ''
    if (idTokenHint) {
      const cipher = await identraSecretCipher(encryptionSecret)
      idTokenHintEnc = await cipher.encrypt(idTokenHint)
    }

    const onboardingToken = await createIdentraPendingOnboarding(db, {
      issuer,
      subject,
      identraSid: identity.sessionId ?? null,
      externalEmail,
      externalEmailVerified,
      externalName,
      externalAvatarUrl,
      authTime: identity.authTime ?? null,
      acr: identity.acr ?? null,
      amr: identity.amr,
      securityVersion,
      idTokenHintEnc,
      mode: 'claim',
      conflictUserId,
      returnTo,
      initiatedAt: tx.createdAt,
      expiresAt: new Date(Date.now() + ONBOARDING_TTL_MS),
    })

    return sendRedirect(
      event,
      `/auth/identra/complete?token=${encodeURIComponent(onboardingToken)}`,
      302,
    )
  }

  const existingByEmail = await db
    .prepare(
      'SELECT id FROM platform_users WHERE lower(email)=lower(?) LIMIT 1',
    )
    .bind(externalEmail)
    .first<{ id: number }>()
  if (existingByEmail) {
    return routeToClaimOnboarding(existingByEmail.id)
  }

  // Brand-new ChronoFrame Cloud user (verified email, signup offer + onboarding trigger, zero admin roles).
  let createdUser: { id: number }
  try {
    createdUser = await createIdentraPlatformUser(db, {
      email: externalEmail,
      name: externalName,
      image: externalAvatarUrl,
    })
  } catch {
    const racedUser = await db
      .prepare(
        'SELECT id FROM platform_users WHERE lower(email)=lower(?) LIMIT 1',
      )
      .bind(externalEmail)
      .first<{ id: number }>()
    if (racedUser) {
      return routeToClaimOnboarding(racedUser.id)
    }
    return redirectError('callback_failed')
  }

  try {
    await upsertIdentraIdentityLink(db, {
      issuer,
      subject,
      userId: createdUser.id,
      externalEmail,
      externalEmailVerified,
      externalName,
      externalAvatarUrl,
      status: 'active',
      lastSecurityVersion: securityVersion,
      expectedExisting: null,
      grantFenceInitiatedAt: tx.createdAt,
    })
    await mintIdentraPlatformSession(event, await cloudAccount(event), db, {
      userId: createdUser.id,
      issuer,
      subject,
      identraSid: identity.sessionId ?? null,
      authTime: identity.authTime ?? null,
      issuedAt: identity.issuedAt,
      initiatedAt: tx.createdAt,
      acr: identity.acr ?? null,
      amr: identity.amr,
      securityVersion,
      idTokenHint,
      encryptionSecret,
    })
  } catch (error) {
    return redirectError(mapCallbackErrorCode(error))
  }

  return sendRedirect(event, returnTo, 302)
})
