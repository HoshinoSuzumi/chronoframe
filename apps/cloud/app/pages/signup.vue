<script setup lang="ts">
const { t } = useI18n()
const { destination, authLink } = useCloudAuthDestination()

import { accountError } from '../utils/account-error'

interface AuthStatusResponse {
  enabled: boolean
  emailEnabled: boolean
  providers?: string[]
  identraSso?: {
    enabled: boolean
    mode: 'optional' | 'primary'
    buttonLabel: string
  }
}

useSeoMeta({
  title: t('cloud.messages.createAnAccountChronoframeCloud'),
  robots: 'noindex',
})
const { data: status } = await useFetch<AuthStatusResponse>('/api/auth/status')
const route = useRoute()
const email = ref(''),
  password = ref(''),
  code = ref(''),
  sent = ref(false),
  busy = ref(false),
  error = ref('')
const codeInput = ref<{ focus(): void }>()
const emailInput = ref<{ inputRef: HTMLInputElement }>()
const codeStatus = ref<'idle' | 'error' | 'success'>('idle')
const { remaining, start: startCooldown } = useCloudCodeCooldown()

const initialIdentraError =
  typeof route.query.identra_error === 'string'
    ? route.query.identra_error.trim()
    : ''
const identraErrorCode = ref(initialIdentraError)
const identraBusy = ref(false)

function identraConfig() {
  return status.value?.identraSso ?? null
}
function identraEnabled() {
  return Boolean(identraConfig()?.enabled)
}
function identraPrimary() {
  return identraEnabled() && identraConfig()?.mode === 'primary'
}
function identraLabel() {
  return identraConfig()?.buttonLabel?.trim() || 'Uniiem ID'
}
function identraErrorMessage() {
  return identraErrorCode.value
    ? accountError(
        { data: { code: identraErrorCode.value }, identra: true },
        t,
        { label: identraLabel() },
      )
    : ''
}
function shouldAutoRedirectIdentra() {
  return (
    !sent.value &&
    identraPrimary() &&
    !initialIdentraError &&
    !route.query.error
  )
}
function signInWithIdentra(replace = false) {
  if (busy.value || identraBusy.value) return
  identraBusy.value = true
  error.value = ''
  identraErrorCode.value = ''
  const url =
    '/api/auth/identra/login?returnTo=' + encodeURIComponent(destination.value)
  if (replace) window.location.replace(url)
  else window.location.assign(url)
}

onMounted(() => {
  if (route.query.identra_error) {
    const url = new URL(window.location.href)
    url.searchParams.delete('identra_error')
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    )
  }
  if (shouldAutoRedirectIdentra()) {
    signInWithIdentra(true)
  }
})

/** Reset feedback when the verification code is edited. */
function editCode() {
  error.value = ''
  codeStatus.value = 'idle'
}
/** Create the account or verify its email while preventing duplicate requests. */
async function submit() {
  if (busy.value || (sent.value && !/^[0-9]{6}$/.test(code.value))) return
  busy.value = true
  error.value = ''
  try {
    if (!sent.value) {
      await $fetch('/api/auth/sign-up/email', {
        method: 'POST',
        body: {
          email: email.value,
          password: password.value,
          name: email.value,
        },
      })
      password.value = ''
      sent.value = true
      startCooldown()
    } else {
      await $fetch('/api/auth/email-otp/verify-email', {
        method: 'POST',
        body: { email: email.value, otp: code.value },
      })
      codeStatus.value = 'success'
      await new Promise((resolve) => setTimeout(resolve, 250))
      await navigateTo(destination.value, { external: true })
    }
  } catch (cause) {
    if (sent.value) codeStatus.value = 'error'
    error.value = accountError(cause, t)
  } finally {
    busy.value = false
    if (sent.value) {
      await nextTick()
      codeInput.value?.focus()
    }
  }
}
/** Resend verification and focus the code only after enabling its input. */
async function resend() {
  if (
    busy.value ||
    remaining.value ||
    !emailInput.value?.inputRef.reportValidity()
  )
    return
  code.value = ''
  editCode()
  busy.value = true
  error.value = ''
  try {
    await $fetch('/api/auth/email-otp/send-verification-otp', {
      method: 'POST',
      body: { email: email.value, type: 'email-verification' },
    })
    sent.value = true
    startCooldown()
  } catch (cause) {
    error.value = accountError(cause, t)
  } finally {
    busy.value = false
    if (sent.value) {
      await nextTick()
      codeInput.value?.focus()
    }
  }
}
</script>
<template>
  <CloudAuthLayout>
    <div
      v-if="status?.enabled && identraPrimary()"
      class="cf-identra-redirect"
    >
      <UniiemLogoBadge
        size="lg"
        surface="dark"
      />
      <h1>
        {{ $t('cloud.identra.continueWith', { label: identraLabel() }) }}
      </h1>
      <p>
        {{ $t('cloud.identra.primarySignupNotice', { label: identraLabel() }) }}
      </p>
      <CfAlert
        v-if="identraErrorMessage()"
        tone="error"
      >
        {{ identraErrorMessage() }}
      </CfAlert>
      <CfAlert
        v-else
        tone="info"
      >
        {{ $t('cloud.identra.redirecting', { label: identraLabel() }) }}
      </CfAlert>
      <p class="cf-auth-hint">
        {{ $t('cloud.identra.redirectingHint') }}
      </p>
      <UButton
        type="button"
        color="neutral"
        variant="solid"
        size="lg"
        block
        class="min-h-11 justify-center gap-2.5 bg-[#101C35] text-white hover:bg-[#1a2c4f] dark:bg-[#f8fafc] dark:text-[#101C35] dark:hover:bg-slate-200"
        :loading="identraBusy"
        :disabled="busy"
        @click="signInWithIdentra(true)"
      >
        <UniiemLogo
          v-if="!identraBusy"
          :height="14"
          variant="inverted"
          compact
        />
        <span>
          {{ $t('cloud.identra.continueWith', { label: identraLabel() }) }}
        </span>
      </UButton>
      <p class="cf-auth-footer">
        {{ $t('cloud.messages.alreadyHaveAnAccount')
        }}<NuxtLink
          :to="authLink('/signin')"
          class="cf-text-link"
          >{{ $t('cloud.messages.logIn') }}</NuxtLink
        >
      </p>
    </div>
    <template v-else>
      <h1>
        {{
          sent
            ? $t('cloud.messages.makeItYours')
            : $t('cloud.messages.aHomeForYourPhotographs')
        }}
      </h1>
      <template
        v-if="
          status?.enabled &&
          (status.emailEnabled || status.providers?.length || identraEnabled())
        "
        ><p>
          {{
            sent
              ? $t('cloud.messages.verifyYourEmailToFinishCreatingYourAccount')
              : $t('cloud.messages.createYourAccountAndFindYourOwnPerspective')
          }}
        </p>
        <div
          v-if="!sent && identraEnabled()"
          class="cf-identra-block"
        >
          <CfAlert
            v-if="identraErrorMessage()"
            tone="error"
          >
            {{ identraErrorMessage() }}
          </CfAlert>
          <UButton
            type="button"
            color="neutral"
            variant="solid"
            size="lg"
            block
            class="min-h-11 justify-center gap-2.5 bg-[#101C35] text-white hover:bg-[#1a2c4f] dark:bg-[#f8fafc] dark:text-[#101C35] dark:hover:bg-slate-200"
            :loading="identraBusy"
            :disabled="busy"
            @click="signInWithIdentra()"
          >
            <UniiemLogo
              v-if="!identraBusy"
              :height="14"
              variant="inverted"
              compact
            />
            <span>
              {{ $t('cloud.identra.continueWith', { label: identraLabel() }) }}
            </span>
          </UButton>
          <USeparator
            v-if="status.emailEnabled || status.providers?.length"
            :label="$t('cloud.identra.orOtherMethods')"
          />
        </div>
        <form
          v-if="status.emailEnabled"
          @submit.prevent="submit"
          :aria-busy="busy"
        >
          <label for="email">{{ $t('cloud.messages.emailAddress') }}</label
          ><CfInput
            id="email"
            ref="emailInput"
            v-model="email"
            type="email"
            autocomplete="email"
            :disabled="busy || identraBusy || sent"
            required
          /><template v-if="!sent"
            ><label for="password">{{ $t('cloud.messages.password') }}</label
            ><CloudPasswordInput
              id="password"
              v-model="password"
              autocomplete="new-password"
              minlength="12"
              maxlength="128"
              :disabled="busy || identraBusy"
              required
            />
            <p class="cf-auth-hint">
              {{
                $t(
                  'cloud.messages.useAtLeast12CharactersAUniquePassphraseWorks',
                )
              }}
            </p></template
          ><template v-else
            ><label for="code">{{
              $t('cloud.messages.emailVerificationCode')
            }}</label
            ><CfCodeSlots
              id="code"
              ref="codeInput"
              v-model="code"
              :aria-label="$t('cloud.messages.emailVerificationCode')"
              :status="codeStatus"
              autofocus
              @edit="editCode"
              @complete="submit"
              :disabled="busy"
              required
          /></template>
          <p
            v-if="error"
            class="cf-error-message"
            role="alert"
          >
            {{ error }}
          </p>
          <CfButton
            type="submit"
            :disabled="identraBusy || (sent && code.length !== 6)"
            :loading="busy"
            >{{
              sent
                ? $t('cloud.messages.verifyEmailAndContinue')
                : $t('cloud.messages.createAccount')
            }}</CfButton
          ><CfButton
            variant="ghost"
            :disabled="busy || identraBusy || !email || remaining > 0"
            @click="resend"
            >{{
              remaining > 0
                ? $t('cloud.auth.resendIn', { seconds: remaining })
                : sent
                  ? $t('cloud.messages.sendANewCode')
                  : $t('cloud.messages.alreadyStartedResendVerification')
            }}</CfButton
          >
        </form>
        <div
          v-if="!sent && status.providers?.length"
          class="cf-auth-alternatives"
        >
          <USeparator
            v-if="status.emailEnabled"
            :label="$t('cloud.account.orContinueWith')"
          />
          <CloudSocialLogin
            v-model:busy="busy"
            :providers="status.providers"
          />
        </div>
        <p class="cf-auth-footer">
          {{ $t('cloud.messages.alreadyHaveAnAccount')
          }}<NuxtLink
            :to="authLink('/signin')"
            class="cf-text-link"
            >{{ $t('cloud.messages.logIn') }}</NuxtLink
          >
        </p></template
      >
      <p
        v-else
        class="cf-notice"
      >
        {{ $t('cloud.messages.registrationIsNotAvailableOnThisDeploymentYet') }}
      </p>
    </template>
  </CloudAuthLayout>
</template>

<style scoped>
.cf-identra-block {
  display: grid;
  gap: 14px;
  margin-top: 22px;
}
.cf-identra-redirect {
  display: grid;
  gap: 14px;
  justify-items: start;
}
.cf-identra-redirect h1 {
  margin: 4px 0 0;
}
.cf-identra-redirect .cf-auth-footer {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: baseline;
  gap: 6px;
  margin: 8px 0 0;
  font-size: 13px;
  line-height: 1.6;
}
</style>
