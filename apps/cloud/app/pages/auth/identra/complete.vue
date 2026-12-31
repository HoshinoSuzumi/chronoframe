<script setup lang="ts">
import { ArrowLeft, Link2, ShieldCheck } from 'lucide-vue-next'
import {
  isIdentraErrorCode,
  normalizeIdentraButtonLabel,
  type IdentraErrorCode,
} from '@chronoframe/contracts/identra-sso'
import { accountError, identraError } from '../../../utils/account-error'

interface IdentraOnboardingInfo {
  mode: 'claim'
  buttonLabel: string
  externalEmail: string
  externalEmailVerified: boolean
  externalName: string | null
  externalAvatarUrl: string | null
  existingEmail: string
  hasPassword: boolean
  twoFactorEnabled: boolean
  emailTwoFactorEnabled: boolean
  preferredTwoFactorMethod: 'totp' | 'email' | null
  returnTo: string | null
  expiresAt: string
}

type SecondFactorMethod = 'totp' | 'email' | 'backup'
type LoadErrorCode = 'missing_token' | 'onboarding_expired' | IdentraErrorCode

const { t } = useI18n()
const route = useRoute()

useSeoMeta({
  title: t('cloud.identra.claim.pageTitle'),
  robots: 'noindex',
})

const token = computed(() =>
  typeof route.query.token === 'string' ? route.query.token.trim() : '',
)

const info = ref<IdentraOnboardingInfo | null>(null)
const loading = ref(true)
const loadErrorCode = ref<LoadErrorCode | null>(null)

const password = ref('')
const emailCode = ref('')
const emailCodeSent = ref(false)
const sendingClaimCode = ref(false)
const claimCodeStatus = ref<'idle' | 'error' | 'success'>('idle')
const claimCooldown = useCloudCodeCooldown()

const secondFactorRequired = ref(false)
const secondFactorMethod = ref<SecondFactorMethod>('totp')
const secondFactorCode = ref('')
const secondFactorEmailSent = ref(false)
const sendingSecondCode = ref(false)
const secondCodeStatus = ref<'idle' | 'error' | 'success'>('idle')
const secondCooldown = useCloudCodeCooldown()

const submitting = ref(false)
const submitErrorCause = ref<unknown>(null)

const buttonLabel = computed(() =>
  normalizeIdentraButtonLabel(info.value?.buttonLabel),
)

const loadErrorText = computed(() => {
  if (!loadErrorCode.value) return ''
  if (loadErrorCode.value === 'missing_token')
    return t('cloud.identra.claim.missingToken')
  if (loadErrorCode.value === 'onboarding_expired')
    return t('cloud.identra.claim.expired')
  return identraError(loadErrorCode.value, t, buttonLabel.value)
})

const submitErrorText = computed(() => {
  if (!submitErrorCause.value) return ''
  return accountError(submitErrorCause.value, t, { label: buttonLabel.value })
})

const availableSecondFactors = computed<SecondFactorMethod[]>(() => {
  const current = info.value
  if (!current) return []
  const methods: SecondFactorMethod[] = []
  if (current.twoFactorEnabled) methods.push('totp')
  if (current.hasPassword && current.emailTwoFactorEnabled)
    methods.push('email')
  if (methods.length === 0 && secondFactorRequired.value) {
    methods.push('totp')
    if (current.hasPassword) methods.push('email')
  }
  if (methods.length > 0) methods.push('backup')
  return methods
})

const canSubmit = computed(() => {
  const current = info.value
  if (
    !current ||
    submitting.value ||
    sendingClaimCode.value ||
    sendingSecondCode.value
  )
    return false
  if (current.hasPassword) {
    if (!password.value) return false
  } else if (!/^[0-9]{6}$/.test(emailCode.value)) {
    return false
  }
  if (secondFactorRequired.value) {
    if (secondFactorMethod.value === 'backup') {
      if (!secondFactorCode.value.trim()) return false
    } else if (!/^[0-9]{6}$/.test(secondFactorCode.value)) {
      return false
    }
  }
  return true
})

function extractErrorMeta(cause: unknown): {
  status: number | undefined
  code: string
} {
  const err = (cause && typeof cause === 'object' ? cause : {}) as {
    statusCode?: number
    status?: number
    code?: unknown
    data?: { code?: unknown; data?: { code?: unknown } }
  }
  const rawCode = err.data?.code ?? err.data?.data?.code ?? err.code
  return {
    status: err.statusCode ?? err.status,
    code: typeof rawCode === 'string' ? rawCode.trim() : '',
  }
}

let activeController: AbortController | null = null

async function loadOnboarding(currentToken: string) {
  activeController?.abort()
  activeController = null

  info.value = null
  loadErrorCode.value = null
  submitErrorCause.value = null
  password.value = ''
  emailCode.value = ''
  emailCodeSent.value = false
  claimCodeStatus.value = 'idle'
  secondFactorRequired.value = false
  secondFactorCode.value = ''
  secondFactorEmailSent.value = false
  secondCodeStatus.value = 'idle'

  if (!currentToken) {
    loading.value = false
    loadErrorCode.value = 'missing_token'
    return
  }

  loading.value = true
  const controller = new AbortController()
  activeController = controller

  try {
    const data = await $fetch<IdentraOnboardingInfo>(
      `/api/auth/identra/onboarding/${encodeURIComponent(currentToken)}`,
      {
        signal: controller.signal,
        cache: 'no-store',
      },
    )
    if (controller.signal.aborted) return
    info.value = data

    const requiresSecond =
      data.twoFactorEnabled || (data.hasPassword && data.emailTwoFactorEnabled)
    secondFactorRequired.value = requiresSecond
    if (
      data.preferredTwoFactorMethod === 'email' &&
      data.hasPassword &&
      data.emailTwoFactorEnabled
    ) {
      secondFactorMethod.value = 'email'
    } else if (data.twoFactorEnabled) {
      secondFactorMethod.value = 'totp'
    } else if (data.hasPassword && data.emailTwoFactorEnabled) {
      secondFactorMethod.value = 'email'
    } else {
      secondFactorMethod.value = 'totp'
    }
  } catch (cause) {
    if (controller.signal.aborted) return
    const { status, code } = extractErrorMeta(cause)
    if (status === 404 || status === 410 || code === 'onboarding_expired') {
      loadErrorCode.value = 'onboarding_expired'
    } else if (isIdentraErrorCode(code)) {
      loadErrorCode.value = code
    } else {
      loadErrorCode.value = 'callback_failed'
    }
  } finally {
    if (!controller.signal.aborted) {
      loading.value = false
    }
  }
}

// Key data fetching strictly on route token only — never watch i18n/t functions.
onMounted(() => {
  void loadOnboarding(token.value)
})

watch(token, (next, prev) => {
  if (next === prev) return
  void loadOnboarding(next)
})

onBeforeUnmount(() => {
  activeController?.abort()
})

function clearClaimCodeFeedback() {
  submitErrorCause.value = null
  claimCodeStatus.value = 'idle'
}

function clearSecondCodeFeedback() {
  submitErrorCause.value = null
  secondCodeStatus.value = 'idle'
}

function selectSecondFactor(method: SecondFactorMethod) {
  if (secondFactorMethod.value === method) return
  secondFactorMethod.value = method
  secondFactorCode.value = ''
  clearSecondCodeFeedback()
}

async function sendOnboardingCode(purpose: 'claim_email' | 'email_2fa') {
  if (!token.value || submitting.value) return
  if (purpose === 'claim_email') {
    if (sendingClaimCode.value || claimCooldown.remaining.value > 0) return
    sendingClaimCode.value = true
  } else {
    if (sendingSecondCode.value || secondCooldown.remaining.value > 0) return
    sendingSecondCode.value = true
  }
  submitErrorCause.value = null

  try {
    await $fetch('/api/auth/identra/onboarding/send-code', {
      method: 'POST',
      body: { token: token.value, purpose },
    })
    if (purpose === 'claim_email') {
      emailCodeSent.value = true
      claimCooldown.start()
    } else {
      secondFactorEmailSent.value = true
      secondCooldown.start()
    }
  } catch (cause) {
    const { status, code } = extractErrorMeta(cause)
    if (status === 404 || status === 410 || code === 'onboarding_expired') {
      info.value = null
      loadErrorCode.value = 'onboarding_expired'
    } else {
      submitErrorCause.value = cause
    }
  } finally {
    if (purpose === 'claim_email') sendingClaimCode.value = false
    else sendingSecondCode.value = false
  }
}

async function submit() {
  const current = info.value
  if (!current || !canSubmit.value) return
  submitting.value = true
  submitErrorCause.value = null

  try {
    const body: Record<string, string> = { token: token.value }
    if (current.hasPassword) {
      body.password = password.value
    } else {
      body.emailCode = emailCode.value.trim()
    }
    if (secondFactorRequired.value && secondFactorCode.value.trim()) {
      body.secondFactorMethod = secondFactorMethod.value
      body.secondFactorCode = secondFactorCode.value.trim()
    }

    const res = await $fetch<{ ok: boolean; redirectTo?: string | null }>(
      '/api/auth/identra/complete-onboarding',
      {
        method: 'POST',
        body,
      },
    )

    if (!current.hasPassword) claimCodeStatus.value = 'success'
    if (secondFactorRequired.value && secondFactorMethod.value !== 'backup') {
      secondCodeStatus.value = 'success'
    }

    const target = sanitizeIdentraReturnTo(
      res.redirectTo ?? current.returnTo,
      '/workspace',
    )
    await navigateTo(target, { external: true, replace: true })
  } catch (cause) {
    const { status, code } = extractErrorMeta(cause)
    if (status === 404 || status === 410 || code === 'onboarding_expired') {
      info.value = null
      loadErrorCode.value = 'onboarding_expired'
      return
    }
    if (code === 'two_factor_required') {
      secondFactorRequired.value = true
      if (
        !current.twoFactorEnabled &&
        current.hasPassword &&
        current.emailTwoFactorEnabled
      ) {
        secondFactorMethod.value = 'email'
      }
    }
    if (code === 'invalid_email_code') {
      claimCodeStatus.value = 'error'
    }
    if (
      code === 'invalid_two_factor_code' &&
      secondFactorMethod.value !== 'backup'
    ) {
      secondCodeStatus.value = 'error'
    }
    submitErrorCause.value = cause
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <CloudAuthLayout>
    <NuxtLink
      to="/signin?local=1"
      class="cf-claim-back"
    >
      <ArrowLeft
        :size="14"
        aria-hidden="true"
      />
      <span>{{ $t('cloud.identra.backToSignIn') }}</span>
    </NuxtLink>

    <div
      class="cf-claim-brand-pair"
      aria-hidden="true"
    >
      <UniiemLogoBadge
        size="lg"
        surface="dark"
      />
      <Link2
        :size="18"
        class="cf-claim-link-icon"
      />
      <span class="cf-claim-app-tile">
        <img
          src="/web-app-manifest-192x192.png"
          width="28"
          height="28"
          alt=""
        />
      </span>
    </div>

    <h1>{{ $t('cloud.identra.claim.title') }}</h1>

    <CfAlert
      v-if="loading"
      tone="info"
      class="cf-claim-alert"
    >
      {{ $t('cloud.identra.claim.checking') }}
    </CfAlert>

    <div
      v-else-if="loadErrorCode || !info"
      class="cf-claim-stack"
    >
      <CfAlert tone="error">
        {{ loadErrorText || $t('cloud.identra.claim.expired') }}
      </CfAlert>
      <CfButton
        to="/signin"
        class="w-full justify-center"
      >
        {{ $t('cloud.identra.restartSignIn') }}
      </CfButton>
    </div>

    <div
      v-else
      class="cf-claim-stack"
    >
      <div class="cf-claim-identity-card">
        <div class="cf-claim-identity-header">
          <div class="cf-claim-identity-main">
            <span class="cf-claim-identity-label">
              {{
                $t('cloud.identra.claim.externalAccount', {
                  label: buttonLabel,
                })
              }}
            </span>
            <strong>{{ info.externalName || info.externalEmail }}</strong>
            <div class="cf-claim-email-row">
              <span>{{ info.externalEmail }}</span>
              <CfBadge
                v-if="info.externalEmailVerified"
                tone="success"
              >
                <ShieldCheck
                  :size="12"
                  aria-hidden="true"
                />
                {{ $t('cloud.messages.verified') }}
              </CfBadge>
            </div>
          </div>
          <span class="cf-claim-provider-pill">
            <UniiemSquareIcon class="size-3.5" />
            <span>{{ buttonLabel }}</span>
          </span>
        </div>

        <div class="cf-claim-local-row">
          <span class="cf-claim-identity-label">
            {{ $t('cloud.identra.claim.localAccount') }}
          </span>
          <span class="cf-claim-local-email">{{ info.existingEmail }}</span>
        </div>
      </div>

      <CfAlert tone="info">
        {{
          $t(
            info.hasPassword
              ? 'cloud.identra.claim.noticePassword'
              : 'cloud.identra.claim.noticeEmailCode',
            { label: buttonLabel },
          )
        }}
      </CfAlert>

      <form
        class="cf-claim-form"
        :aria-busy="submitting"
        @submit.prevent="submit"
      >
        <div
          v-if="info.hasPassword"
          class="cf-auth-field"
        >
          <label for="claim-password">
            {{ $t('cloud.identra.claim.passwordLabel') }}
          </label>
          <CloudPasswordInput
            id="claim-password"
            v-model="password"
            autocomplete="current-password"
            :disabled="submitting"
            required
          />
        </div>

        <div
          v-else
          class="cf-claim-code-group"
        >
          <div class="cf-claim-code-header">
            <label for="claim-email-code">
              {{ $t('cloud.messages.emailVerificationCode') }}
            </label>
            <CfButton
              type="button"
              variant="outline"
              size="sm"
              :loading="sendingClaimCode"
              :disabled="submitting || claimCooldown.remaining.value > 0"
              @click="sendOnboardingCode('claim_email')"
            >
              {{
                claimCooldown.remaining.value > 0
                  ? $t('cloud.auth.resendIn', {
                      seconds: claimCooldown.remaining.value,
                    })
                  : $t('cloud.identra.claim.sendCode')
              }}
            </CfButton>
          </div>
          <p
            v-if="emailCodeSent"
            class="cf-auth-hint"
          >
            {{
              $t('cloud.identra.claim.codeSent', { email: info.existingEmail })
            }}
          </p>
          <CfCodeSlots
            id="claim-email-code"
            v-model="emailCode"
            :aria-label="$t('cloud.messages.emailVerificationCode')"
            :status="claimCodeStatus"
            :disabled="submitting"
            required
            @edit="clearClaimCodeFeedback"
          />
        </div>

        <div
          v-if="secondFactorRequired"
          class="cf-claim-2fa"
        >
          <div class="cf-claim-2fa-heading">
            <h2>{{ $t('cloud.identra.claim.secondFactorHeading') }}</h2>
            <p class="cf-auth-hint">
              {{
                $t('cloud.identra.claim.secondFactorHelp', {
                  label: buttonLabel,
                })
              }}
            </p>
          </div>

          <div
            v-if="availableSecondFactors.length > 1"
            class="cf-claim-2fa-tabs"
            :aria-label="$t('cloud.messages.verificationMethod')"
          >
            <CfButton
              v-for="method in availableSecondFactors"
              :key="method"
              type="button"
              size="sm"
              :variant="secondFactorMethod === method ? 'secondary' : 'ghost'"
              :aria-pressed="secondFactorMethod === method"
              :disabled="submitting"
              @click="selectSecondFactor(method)"
            >
              {{
                $t(
                  method === 'totp'
                    ? 'cloud.security.authenticator'
                    : method === 'email'
                      ? 'cloud.security.email'
                      : 'cloud.messages.recoveryCode',
                )
              }}
            </CfButton>
          </div>

          <div
            v-if="secondFactorMethod === 'email'"
            class="cf-claim-code-group"
          >
            <div class="cf-claim-code-header">
              <label for="claim-2fa-email">
                {{ $t('cloud.messages.emailVerificationCode') }}
              </label>
              <CfButton
                type="button"
                variant="outline"
                size="sm"
                :loading="sendingSecondCode"
                :disabled="submitting || secondCooldown.remaining.value > 0"
                @click="sendOnboardingCode('email_2fa')"
              >
                {{
                  secondCooldown.remaining.value > 0
                    ? $t('cloud.auth.resendIn', {
                        seconds: secondCooldown.remaining.value,
                      })
                    : $t('cloud.identra.claim.sendSecondFactorCode')
                }}
              </CfButton>
            </div>
            <p
              v-if="secondFactorEmailSent"
              class="cf-auth-hint"
            >
              {{
                $t('cloud.identra.claim.secondFactorCodeSent', {
                  email: info.existingEmail,
                })
              }}
            </p>
            <CfCodeSlots
              id="claim-2fa-email"
              v-model="secondFactorCode"
              :aria-label="$t('cloud.messages.emailVerificationCode')"
              :status="secondCodeStatus"
              :disabled="submitting"
              required
              @edit="clearSecondCodeFeedback"
            />
          </div>

          <div
            v-else-if="secondFactorMethod === 'totp'"
            class="cf-auth-field"
          >
            <label for="claim-2fa-totp">
              {{ $t('cloud.messages.authenticatorCode') }}
            </label>
            <CfCodeSlots
              id="claim-2fa-totp"
              v-model="secondFactorCode"
              :aria-label="$t('cloud.messages.authenticatorCode')"
              :status="secondCodeStatus"
              :disabled="submitting"
              required
              @edit="clearSecondCodeFeedback"
            />
          </div>

          <div
            v-else
            class="cf-auth-field"
          >
            <label for="claim-2fa-backup">
              {{ $t('cloud.messages.recoveryCode') }}
            </label>
            <CfInput
              id="claim-2fa-backup"
              v-model="secondFactorCode"
              autocomplete="off"
              :disabled="submitting"
              required
              @input="clearSecondCodeFeedback"
            />
          </div>
        </div>

        <p
          v-if="submitErrorText"
          role="alert"
          class="cf-error-message"
        >
          {{ submitErrorText }}
        </p>

        <CfButton
          type="submit"
          :loading="submitting"
          :disabled="!canSubmit"
        >
          {{
            $t(
              submitting
                ? 'cloud.identra.claim.submitting'
                : 'cloud.identra.claim.submit',
            )
          }}
        </CfButton>
      </form>
    </div>
  </CloudAuthLayout>
</template>

<style scoped>
.cf-claim-back {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted-foreground);
  margin-bottom: 18px;
}
.cf-claim-back:hover {
  color: var(--foreground);
}
.cf-claim-brand-pair {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 4px;
}
.cf-claim-link-icon {
  color: var(--muted-foreground);
  flex-shrink: 0;
}
.cf-claim-app-tile {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--card);
  overflow: hidden;
  flex-shrink: 0;
}
.cf-claim-alert {
  margin-top: 18px;
}
.cf-claim-stack {
  display: grid;
  gap: 16px;
  margin-top: 18px;
}
.cf-claim-identity-card {
  display: grid;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--muted);
}
.cf-claim-identity-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.cf-claim-identity-main {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.cf-claim-identity-main strong {
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.cf-claim-identity-label {
  font-size: 11px;
  color: var(--muted-foreground);
}
.cf-claim-email-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.cf-claim-provider-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--card);
  font-size: 12px;
  font-weight: 550;
  white-space: nowrap;
  flex-shrink: 0;
}
.cf-claim-local-row {
  display: grid;
  gap: 2px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.cf-claim-local-email {
  font-size: 13px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.cf-claim-form {
  margin-top: 0 !important;
}
.cf-claim-code-group {
  display: grid;
  gap: 10px;
}
.cf-claim-code-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.cf-claim-2fa {
  display: grid;
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.cf-claim-2fa-heading h2 {
  font-size: 14px;
  font-weight: 600;
}
.cf-claim-2fa-heading p {
  margin-top: 4px;
}
.cf-claim-2fa-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
</style>
