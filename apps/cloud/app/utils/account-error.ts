import {
  isIdentraErrorCode,
  normalizeIdentraButtonLabel,
} from '@chronoframe/contracts/identra-sso'

type TranslateFn = (key: string, params?: Record<string, unknown>) => string

function translateWithLabel(t: TranslateFn, key: string, label: string) {
  const translated = t(key, { label })
  return translated.includes('{label}')
    ? translated.replaceAll('{label}', label)
    : translated
}

/** Map a typed or unknown Identra error code to localized copy without leaking raw provider text. */
export function identraError(
  code: unknown,
  t: TranslateFn,
  label?: string,
): string {
  const providerLabel = normalizeIdentraButtonLabel(label)
  if (isIdentraErrorCode(code)) {
    return translateWithLabel(t, `cloud.identra.errors.${code}`, providerLabel)
  }
  return translateWithLabel(
    t,
    'cloud.identra.errors.callback_failed',
    providerLabel,
  )
}

/** Present actionable auth errors without exposing raw server/provider failures. */
export function accountError(
  cause: unknown,
  t: TranslateFn,
  options?: { label?: string },
) {
  const error = (cause && typeof cause === 'object' ? cause : {}) as {
    statusCode?: number
    status?: number
    identra?: boolean
    code?: unknown
    message?: string
    data?: { message?: string; code?: unknown; data?: { code?: unknown } }
  }
  const status = error.statusCode ?? error.status
  if (status === 429)
    return t('cloud.messages.tooManyAttemptsPleaseWaitBeforeTryingAgain')
  const rawCode = error.data?.code ?? error.data?.data?.code ?? error.code
  const code = typeof rawCode === 'string' ? rawCode.trim() : ''
  if (isIdentraErrorCode(code) || error.identra) {
    return identraError(code, t, options?.label)
  }
  if (code === 'ACCOUNT_SUSPENDED')
    return (
      t('cloud.enforcement.accountSuspended') +
      ' ' +
      (error.data?.message ?? error.message ?? '')
    )
  if (code === 'LAST_FACTOR') return t('cloud.security.factorChanged')
  if (code === 'FACTOR_NOT_ENABLED')
    return t('cloud.security.methodUnavailable')
  if (code === 'INVALID_TWO_FACTOR_COOKIE')
    return t('cloud.security.challengeExpired')
  if (code === 'AUTHENTICATOR_REQUIRED')
    return t('cloud.messages.useYourAuthenticatorOrAnUnusedRecoveryCodeTo')
  if (code.includes('PASSWORD_TOO_SHORT'))
    return t('cloud.messages.useAPasswordWithAtLeast12Characters')
  if (code.includes('EMAIL_NOT_VERIFIED'))
    return t('cloud.messages.verifyYourEmailBeforeSigningInYouCanRequest')
  if (code.includes('USER_ALREADY_EXISTS'))
    return t('cloud.messages.anAccountMayAlreadyUseThisEmailTrySigning')
  if (
    code.includes('OTP') ||
    code.includes('TOTP') ||
    code.includes('BACKUP_CODE')
  )
    return t('cloud.messages.thisCodeIsInvalidOrExpiredCheckItAnd')
  if (code.includes('PASSWORD') || code.includes('CREDENTIAL'))
    return t('cloud.messages.theEmailOrPasswordIsIncorrectCheckYourDetails')
  if (code.includes('TOKEN'))
    return t('cloud.messages.thisLinkIsInvalidOrExpiredPleaseRequestA')
  if (
    code === 'SESSION_NOT_FRESH' ||
    code.includes('FRESH_SESSION') ||
    code.includes('SESSION_IS_NOT_FRESH')
  )
    return t('cloud.messages.pleaseSignOutAndSignInAgainBeforeChanging')
  if (status === 401) return t('cloud.messages.sessionExpiredSignInAgain')
  return t('cloud.messages.weCouldNotCompleteThisRequestPleaseTryAgain')
}
