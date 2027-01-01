/** One logout behavior for account settings and the portal account menu. */
export function useCloudSignOut() {
  const { t } = useI18n()
  const nuxtApp = useNuxtApp(),
    context = useEntryContext(),
    catalog = useState('platform-site-catalog'),
    userId = useState('platform-user-id'),
    identity = usePortalIdentity(),
    settings = useSettingsStore()
  const busy = ref(false),
    error = ref('')
  async function signOut() {
    if (busy.value) return
    busy.value = true
    error.value = ''
    try {
      // 1. Capture optional Identra RP-Initiated Logout URL while the session cookie is still valid.
      let endSessionUrl: string | null = null
      try {
        const prepared = await $fetch<{ endSessionUrl?: string | null }>(
          '/api/auth/identra/prepare-logout',
          { method: 'POST', timeout: 5000 },
        )
        if (
          typeof prepared?.endSessionUrl === 'string' &&
          /^https?:\/\//i.test(prepared.endSessionUrl)
        ) {
          endSessionUrl = prepared.endSessionUrl
        }
      } catch {
        // Never allow SSO logout preparation failures to block local sign-out.
      }

      // 2. End the local Better Auth session and clear all portal state.
      await $fetch('/api/auth/sign-out', { method: 'POST' })
      nuxtApp.runWithContext(() => {
        clearNuxtData()
        context.value = null
        catalog.value = null
        userId.value = null
        identity.value = null
        settings.$reset()
      })

      // 3. Complete active RP-Initiated Logout when primary SSO returned an end-session URL,
      //    otherwise return to /signin?logged_out=1 to prevent immediate primary-SSO auto-relogin.
      if (endSessionUrl) {
        if (import.meta.client) {
          window.location.assign(endSessionUrl)
          return
        }
        await nuxtApp.runWithContext(() =>
          navigateTo(endSessionUrl, { external: true }),
        )
        return
      }
      await nuxtApp.runWithContext(() =>
        navigateTo('/signin?logged_out=1', { external: true }),
      )
    } catch {
      error.value = t('cloud.messages.weCouldNotSignYouOutPleaseTryAgain')
    } finally {
      busy.value = false
    }
  }
  return { busy, error, signOut }
}
