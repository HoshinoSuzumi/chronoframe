import { purchaseReturnPath } from '../utils/plan-purchase'

const AUTH_LOOP_PREFIXES = [
  '/signin',
  '/signup',
  '/auth',
  '/forgot-password',
  '/reset-password',
  '/api',
]

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Sanitize a relative return path for Identra login, link, and onboarding redirects. */
export function sanitizeIdentraReturnTo(
  raw: unknown,
  fallback = '/workspace',
): string {
  if (typeof raw !== 'string') return fallback
  const value = raw.trim()
  if (
    !value ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    hasControlCharacter(value)
  )
    return fallback
  try {
    const parsed = new URL(value, 'https://portal.invalid')
    if (parsed.origin !== 'https://portal.invalid') return fallback
    const lower = parsed.pathname.toLowerCase()
    if (
      AUTH_LOOP_PREFIXES.some(
        (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
      )
    )
      return fallback
    parsed.searchParams.delete('identra')
    parsed.searchParams.delete('identra_error')
    parsed.searchParams.delete('local')
    parsed.searchParams.delete('logged_out')
    const search = parsed.searchParams.toString()
    return (
      `${parsed.pathname}${search ? `?${search}` : ''}${parsed.hash}` ||
      fallback
    )
  } catch {
    return fallback
  }
}

export function identraLoginHref(returnTo?: string): string {
  const safe = sanitizeIdentraReturnTo(returnTo, '/workspace')
  return `/api/auth/identra/login?returnTo=${encodeURIComponent(safe)}`
}

export function identraLinkHref(returnTo = '/account#security'): string {
  const safe = sanitizeIdentraReturnTo(returnTo, '/account#security')
  return `/api/auth/identra/link?returnTo=${encodeURIComponent(safe)}`
}

export function useCloudAuthDestination() {
  const route = useRoute()
  const destination = computed(
    () => purchaseReturnPath(route.query.next) ?? '/workspace',
  )
  const identraLoginUrl = computed(() => identraLoginHref(destination.value))
  function authLink(path: '/signin' | '/signup' | '/forgot-password') {
    const next = purchaseReturnPath(route.query.next)
    return { path, query: next ? { next } : {} }
  }
  return { destination, identraLoginUrl, authLink }
}
