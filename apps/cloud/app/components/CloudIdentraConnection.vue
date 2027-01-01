<script setup lang="ts">
import {
  ExternalLink,
  MonitorSmartphone,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from 'lucide-vue-next'
import {
  normalizeIdentraButtonLabel,
  trimTrailingSlashes,
  type IdentraErrorCode,
  type IdentraLinkStatus,
  type IdentraSsoMode,
} from '@chronoframe/contracts/identra-sso'
import { accountError, identraError } from '../utils/account-error'

interface IdentraLinkStatusResponse {
  configured: boolean
  enabled: boolean
  mode: IdentraSsoMode
  buttonLabel: string
  linked: boolean
  status: IdentraLinkStatus | null
  externalEmail: string | null
  externalEmailVerified: boolean
  externalName: string | null
  externalAvatarUrl: string | null
  linkedAt: string | null
  accountPortalUrl: string | null
  canUnlink: boolean
  unlinkBlockedReason: IdentraErrorCode | null
  hasLocalPassword: boolean
}

const props = defineProps<{
  refreshTrigger?: number
}>()

const { t, locale } = useI18n()
const route = useRoute()
const toast = useToast()
const identity = usePortalIdentity()

const {
  data: linkStatus,
  error: loadError,
  refresh,
} = await useFetch<IdentraLinkStatusResponse>('/api/auth/identra/link/status', {
  key: `identra-link-status-${identity.value?.id ?? 'anon'}`,
})

watch(
  () => props.refreshTrigger,
  (next, prev) => {
    if (next !== undefined && next !== prev) void refresh()
  },
)

const callbackLinked = ref(route.query.identra === 'linked')
const callbackErrorCode = ref(
  typeof route.query.identra_error === 'string'
    ? route.query.identra_error.trim()
    : '',
)

const retrying = ref(false)
const linking = ref(false)
const syncingAvatar = ref(false)
const unlinkOpen = ref(false)
const unlinking = ref(false)
const currentPassword = ref('')
const unlinkModalError = ref('')
const actionFeedback = ref<{ tone: 'success' | 'error'; text: string } | null>(
  null,
)

const buttonLabel = computed(() =>
  normalizeIdentraButtonLabel(linkStatus.value?.buttonLabel),
)

const visible = computed(() =>
  Boolean(
    linkStatus.value?.configured ||
    linkStatus.value?.linked ||
    callbackLinked.value ||
    callbackErrorCode.value ||
    loadError.value ||
    retrying.value,
  ),
)

const portalBase = computed(() => {
  const url = linkStatus.value?.accountPortalUrl?.trim()
  if (!url || !/^https?:\/\//i.test(url)) return null
  return trimTrailingSlashes(url)
})

const formattedLinkedDate = computed(() => {
  const raw = linkStatus.value?.linkedAt
  if (!raw) return null
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) return null
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: 'medium',
  }).format(parsed)
})

const unlinkBlockedText = computed(() => {
  if (!linkStatus.value?.linked || linkStatus.value.canUnlink) return ''
  return identraError(
    linkStatus.value.unlinkBlockedReason ?? 'last_login_method',
    t,
    buttonLabel.value,
  )
})

const callbackErrorText = computed(() =>
  callbackErrorCode.value
    ? identraError(callbackErrorCode.value, t, buttonLabel.value)
    : '',
)

onMounted(() => {
  if (callbackLinked.value) {
    toast.add({
      title: t('cloud.identra.linkedSuccess', { label: buttonLabel.value }),
      color: 'success',
    })
  } else if (callbackErrorText.value) {
    toast.add({
      title: callbackErrorText.value,
      color: 'error',
    })
  }

  if (route.query.identra || route.query.identra_error) {
    const url = new URL(window.location.href)
    url.searchParams.delete('identra')
    url.searchParams.delete('identra_error')
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    )
  }
})

async function retryLoad() {
  if (retrying.value) return
  retrying.value = true
  try {
    await refresh()
  } finally {
    retrying.value = false
  }
}

function startLink() {
  if (linking.value || !linkStatus.value?.enabled) return
  linking.value = true
  actionFeedback.value = null
  window.location.assign(identraLinkHref('/account#security'))
}

async function syncAvatar() {
  if (syncingAvatar.value || !linkStatus.value?.linked) return
  syncingAvatar.value = true
  actionFeedback.value = null
  try {
    const res = await $fetch<{ ok: boolean; image?: string }>(
      '/api/auth/identra/sync-avatar',
      { method: 'POST' },
    )
    if (res.image && identity.value) {
      identity.value = { ...identity.value, image: res.image }
    }
    await refresh()
    const message = t('cloud.identra.avatarSynced', {
      label: buttonLabel.value,
    })
    actionFeedback.value = { tone: 'success', text: message }
    toast.add({ title: message, color: 'success' })
  } catch (cause) {
    const err = (cause && typeof cause === 'object' ? cause : {}) as {
      statusCode?: number
      status?: number
      data?: { code?: unknown; data?: { code?: unknown } }
    }
    const status = err.statusCode ?? err.status
    const rawCode = err.data?.code ?? err.data?.data?.code
    const code = typeof rawCode === 'string' ? rawCode.trim() : ''
    const message =
      status === 429 || status === 401 || (code && code !== 'invalid_request')
        ? accountError(cause, t, { label: buttonLabel.value })
        : t('cloud.identra.avatarSyncFailed', { label: buttonLabel.value })
    actionFeedback.value = { tone: 'error', text: message }
    toast.add({ title: message, color: 'error' })
  } finally {
    syncingAvatar.value = false
  }
}

function openUnlinkModal() {
  if (!linkStatus.value?.canUnlink || unlinking.value) return
  currentPassword.value = ''
  unlinkModalError.value = ''
  unlinkOpen.value = true
}

function closeUnlinkModal() {
  if (unlinking.value) return
  currentPassword.value = ''
  unlinkModalError.value = ''
  unlinkOpen.value = false
}

async function confirmUnlink() {
  if (unlinking.value || !linkStatus.value?.canUnlink) return
  if (linkStatus.value.hasLocalPassword && !currentPassword.value) return
  unlinking.value = true
  unlinkModalError.value = ''
  actionFeedback.value = null
  try {
    await $fetch('/api/auth/identra/link', {
      method: 'DELETE',
      body: linkStatus.value.hasLocalPassword
        ? { currentPassword: currentPassword.value }
        : {},
    })
    currentPassword.value = ''
    unlinkOpen.value = false
    callbackLinked.value = false
    callbackErrorCode.value = ''
    await refresh()
    if (identity.value?.id) {
      void refreshNuxtData(`account-connections-${identity.value.id}`)
    }
    const message = t('cloud.identra.unlinkedSuccess', {
      label: buttonLabel.value,
    })
    actionFeedback.value = { tone: 'success', text: message }
    toast.add({ title: message, color: 'success' })
  } catch (cause) {
    const message = accountError(cause, t, { label: buttonLabel.value })
    unlinkModalError.value = message
    toast.add({ title: message, color: 'error' })
  } finally {
    unlinking.value = false
  }
}
</script>

<template>
  <CfCard
    v-if="visible"
    class="cf-security-card"
  >
    <div class="cf-settings-intro">
      <div class="cf-identra-intro-head">
        <UniiemLogoBadge
          size="md"
          surface="dark"
        />
        <div class="cf-identra-intro-title">
          <h2>
            {{
              linkStatus && !linkStatus.linked
                ? $t('cloud.identra.linkHeading', { label: buttonLabel })
                : buttonLabel
            }}
          </h2>
          <CfBadge
            v-if="linkStatus?.linked && linkStatus.status === 'active'"
            tone="success"
          >
            {{ $t('cloud.identra.status.active') }}
          </CfBadge>
          <CfBadge
            v-else-if="linkStatus?.linked && linkStatus.status === 'frozen'"
            tone="warning"
          >
            {{ $t('cloud.identra.status.frozen') }}
          </CfBadge>
          <UBadge
            v-else-if="linkStatus?.linked && linkStatus.status === 'revoked'"
            color="error"
            variant="subtle"
          >
            {{ $t('cloud.identra.status.revoked') }}
          </UBadge>
          <CfBadge
            v-else-if="linkStatus"
            tone="neutral"
          >
            {{ $t('cloud.identra.status.unlinked') }}
          </CfBadge>
        </div>
      </div>
      <p>
        {{
          $t(
            linkStatus?.linked
              ? 'cloud.identra.linkedDescription'
              : 'cloud.identra.unlinkedDescription',
            { label: buttonLabel },
          )
        }}
      </p>
    </div>

    <div class="cf-settings-body cf-identra-body">
      <CfAlert
        v-if="loadError || (retrying && !linkStatus)"
        tone="error"
      >
        {{ $t('cloud.identra.loadFailed', { label: buttonLabel }) }}
        <template #actions>
          <CfButton
            type="button"
            variant="secondary"
            size="sm"
            :loading="retrying"
            :disabled="retrying"
            @click="retryLoad"
          >
            {{ $t('cloud.messages.retry') }}
          </CfButton>
        </template>
      </CfAlert>

      <CfAlert
        v-if="callbackLinked && !actionFeedback"
        tone="success"
      >
        {{ $t('cloud.identra.linkedSuccess', { label: buttonLabel }) }}
      </CfAlert>

      <CfAlert
        v-if="callbackErrorText && !actionFeedback"
        tone="error"
      >
        {{ callbackErrorText }}
      </CfAlert>

      <CfAlert
        v-if="actionFeedback"
        :tone="actionFeedback.tone"
      >
        {{ actionFeedback.text }}
      </CfAlert>

      <template v-if="linkStatus?.linked">
        <div class="cf-identra-identity">
          <div
            v-if="linkStatus.externalName"
            class="cf-identra-name"
          >
            {{ linkStatus.externalName }}
          </div>
          <div
            v-if="linkStatus.externalEmail"
            class="cf-identra-email-row"
          >
            <span>
              {{
                $t('cloud.identra.linkedEmail', {
                  email: linkStatus.externalEmail,
                })
              }}
            </span>
            <CfBadge
              v-if="linkStatus.externalEmailVerified"
              tone="success"
            >
              <ShieldCheck
                :size="12"
                aria-hidden="true"
              />
              {{ $t('cloud.messages.verified') }}
            </CfBadge>
          </div>
          <p
            v-if="formattedLinkedDate"
            class="cf-field-hint"
          >
            {{ $t('cloud.identra.linkedAt', { date: formattedLinkedDate }) }}
          </p>
        </div>

        <CfAlert
          v-if="linkStatus.status === 'frozen'"
          tone="error"
        >
          {{ $t('cloud.identra.statusFrozenHint', { label: buttonLabel }) }}
        </CfAlert>
        <CfAlert
          v-else-if="linkStatus.status === 'revoked'"
          tone="error"
        >
          {{ $t('cloud.identra.statusRevokedHint', { label: buttonLabel }) }}
        </CfAlert>

        <div class="cf-identra-actions">
          <UButton
            v-if="portalBase"
            color="neutral"
            variant="solid"
            size="sm"
            :href="portalBase"
            target="_blank"
            rel="noopener noreferrer"
            class="gap-2 bg-[#101C35] text-white hover:bg-[#1a2c4f] dark:bg-[#f8fafc] dark:text-[#101C35] dark:hover:bg-slate-200"
          >
            <UniiemLogo
              :height="13"
              variant="inverted"
              compact
            />
            <span>
              {{ $t('cloud.identra.manageAccount', { label: buttonLabel }) }}
            </span>
            <ExternalLink
              :size="13"
              aria-hidden="true"
            />
          </UButton>

          <CfButton
            v-if="portalBase"
            variant="outline"
            size="sm"
            :href="`${portalBase}/security`"
            target="_blank"
            rel="noopener noreferrer"
          >
            <ShieldCheck
              :size="14"
              aria-hidden="true"
            />
            {{ $t('cloud.identra.portalSecurity') }}
          </CfButton>

          <CfButton
            v-if="portalBase"
            variant="outline"
            size="sm"
            :href="`${portalBase}/devices`"
            target="_blank"
            rel="noopener noreferrer"
          >
            <MonitorSmartphone
              :size="14"
              aria-hidden="true"
            />
            {{ $t('cloud.identra.portalDevices') }}
          </CfButton>

          <UButton
            v-if="linkStatus.status === 'revoked' && linkStatus.enabled"
            type="button"
            color="neutral"
            variant="solid"
            size="sm"
            :loading="linking"
            :disabled="unlinking"
            class="gap-2 bg-[#101C35] text-white hover:bg-[#1a2c4f] dark:bg-[#f8fafc] dark:text-[#101C35] dark:hover:bg-slate-200"
            @click="startLink"
          >
            <UniiemLogo
              v-if="!linking"
              :height="13"
              variant="inverted"
              compact
            />
            <span>
              {{
                $t(
                  linking
                    ? 'cloud.identra.linking'
                    : 'cloud.identra.linkAction',
                  { label: buttonLabel },
                )
              }}
            </span>
          </UButton>

          <CfButton
            v-if="linkStatus.status === 'active'"
            variant="outline"
            size="sm"
            :loading="syncingAvatar"
            :disabled="unlinking"
            @click="syncAvatar"
          >
            <RefreshCw
              v-if="!syncingAvatar"
              :size="14"
              aria-hidden="true"
            />
            {{
              $t(
                syncingAvatar
                  ? 'cloud.identra.syncingAvatar'
                  : 'cloud.identra.syncAvatar',
                { label: buttonLabel },
              )
            }}
          </CfButton>

          <UTooltip
            :text="unlinkBlockedText"
            :disabled="linkStatus.canUnlink"
          >
            <span class="inline-flex">
              <CfButton
                variant="outline"
                size="sm"
                :disabled="unlinking || syncingAvatar || !linkStatus.canUnlink"
                @click="openUnlinkModal"
              >
                <Unlink
                  :size="14"
                  aria-hidden="true"
                />
                {{
                  $t(
                    unlinking
                      ? 'cloud.identra.unlinking'
                      : 'cloud.identra.unlinkAction',
                  )
                }}
              </CfButton>
            </span>
          </UTooltip>
        </div>

        <p
          v-if="unlinkBlockedText"
          class="cf-field-hint"
        >
          {{ unlinkBlockedText }}
        </p>
      </template>

      <template v-else-if="linkStatus">
        <div
          v-if="linkStatus.enabled"
          class="cf-identra-actions"
        >
          <UButton
            type="button"
            color="neutral"
            variant="solid"
            size="md"
            :loading="linking"
            class="gap-2 bg-[#101C35] text-white hover:bg-[#1a2c4f] dark:bg-[#f8fafc] dark:text-[#101C35] dark:hover:bg-slate-200"
            @click="startLink"
          >
            <UniiemLogo
              v-if="!linking"
              :height="14"
              variant="inverted"
              compact
            />
            <span>
              {{
                $t(
                  linking
                    ? 'cloud.identra.linking'
                    : 'cloud.identra.linkAction',
                  { label: buttonLabel },
                )
              }}
            </span>
          </UButton>
        </div>
        <p
          v-else
          class="cf-field-hint"
        >
          {{ $t('cloud.identra.disabledNotice', { label: buttonLabel }) }}
        </p>
      </template>
    </div>

    <UModal
      :open="unlinkOpen"
      :title="$t('cloud.identra.unlinkConfirmTitle', { label: buttonLabel })"
      :description="$t('cloud.identra.unlinkConfirmBody')"
      @update:open="!$event && closeUnlinkModal()"
    >
      <template #body>
        <form
          id="identra-unlink-form"
          class="cf-identra-unlink-form"
          @submit.prevent="confirmUnlink"
        >
          <template v-if="linkStatus?.hasLocalPassword">
            <label for="identra-unlink-password">
              {{ $t('cloud.messages.currentPassword') }}
            </label>
            <CfInput
              id="identra-unlink-password"
              v-model="currentPassword"
              type="password"
              autocomplete="current-password"
              required
              :disabled="unlinking"
              autofocus
            />
          </template>
          <p
            v-else
            class="cf-field-hint"
          >
            {{ $t('cloud.security.recentSignIn') }}
          </p>
          <p
            v-if="unlinkModalError"
            class="cf-error-message"
            role="alert"
          >
            {{ unlinkModalError }}
          </p>
        </form>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2">
          <CfButton
            variant="outline"
            :disabled="unlinking"
            @click="closeUnlinkModal"
          >
            {{ $t('cloud.messages.cancel') }}
          </CfButton>
          <CfButton
            type="submit"
            form="identra-unlink-form"
            variant="destructive"
            :loading="unlinking"
            :disabled="
              Boolean(linkStatus?.hasLocalPassword && !currentPassword)
            "
          >
            {{ $t('cloud.identra.unlinkConfirmAction') }}
          </CfButton>
        </div>
      </template>
    </UModal>
  </CfCard>
</template>

<style scoped>
.cf-identra-intro-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 10px;
}
.cf-identra-intro-title {
  display: grid;
  gap: 4px;
  justify-items: start;
}
.cf-identra-intro-title h2 {
  margin-bottom: 0;
}
.cf-identra-body {
  display: grid;
  gap: 14px;
  align-content: start;
}
.cf-identra-identity {
  display: grid;
  gap: 6px;
}
.cf-identra-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--foreground);
  overflow-wrap: anywhere;
}
.cf-identra-email-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.cf-identra-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cf-identra-unlink-form {
  display: grid;
  gap: 10px;
}
</style>
