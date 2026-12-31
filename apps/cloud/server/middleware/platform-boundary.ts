import { isProcessorAction } from '@chronoframe/contracts/processor'
import { accountRouteAllowed } from '../utils/account-routes'
/** Enable explicit platform endpoints only; never fall back to Self-hosted APIs. */
export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  let path: string
  try {
    path = decodeURIComponent(getRequestURL(event).pathname).toLowerCase()
  } catch {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid request path',
    })
  }
  const platformRoute =
    [
      '/api/cloud-analytics',
      '/api/analytics/visit',
      '/api/analytics/report',
      '/api/auth/status',
      '/api/auth/session',
      '/api/auth/marketing-session',
      '/api/auth/logout',
      '/api/auth/security',
      '/api/auth/identra/config',
      '/api/auth/identra/login',
      '/api/auth/identra/link',
      '/api/auth/identra/link/status',
      '/api/auth/identra/callback',
      '/api/auth/identra/onboarding/send-code',
      '/api/auth/identra/complete-onboarding',
      '/api/auth/identra/sync-avatar',
      '/api/auth/identra/prepare-logout',
      '/api/auth/identra/backchannel-logout',
      '/api/auth/identra/webhook',
      '/api/account/profile',
      '/api/account/connections',
      '/api/sites',
      '/api/billing/catalog',
      '/api/billing/trial',
      '/api/onboarding',
      '/api/legal/terms',
      '/api/legal/privacy',
      '/api/billing/workspaces',
      '/api/billing/plan',
      '/api/billing/redeem',
      '/api/billing/payments',
      '/api/webhooks/creem',
      '/api/workspaces/default',
    ].includes(path) ||
    /^\/api\/auth\/identra\/onboarding\/[a-z0-9_-]{8,128}$/.test(path) ||
    /^\/api\/workspaces\/[1-9][0-9]*\/settings$/.test(path) ||
    /^\/api\/webhooks\/dodo\/[a-z][a-z0-9_-]{0,63}$/.test(path) ||
    /^\/api\/sites\/[1-9][0-9]*\/(?:context|events|settings|domains|map)$/.test(
      path,
    )
  const processorAction = /^\/api\/internal\/worker\/([a-z-]+)$/.exec(path)?.[1]
  if (
    /^\/api\/sites\/[1-9][0-9]*\/media(?:\/|$)/.test(path) ||
    isProcessorAction(processorAction)
  )
    return
  if (platformRoute || accountRouteAllowed(path, event.method)) return
  if (path === '/api' || (path.startsWith('/api/') && path !== '/api/health')) {
    throw createError({ statusCode: 503, statusMessage: 'Service unavailable' })
  }
})
