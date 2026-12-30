import { DEFAULT_TRANSACTION_TTL_SECONDS } from '@uniiem/identra/constants'
import {
  createIdentraAuthTx,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import {
  defineEventHandler,
  getQuery,
  sendRedirect,
  setResponseHeader,
} from 'h3'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../shared/platform/runtime'
import {
  getIdentraClient,
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo,
} from '../../../utils/identra'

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

  const query = getQuery(event)
  const returnTo = sanitizeIdentraReturnTo(
    query.returnTo ?? query.next,
    config.portalOrigin,
    '/workspace',
  )

  try {
    const client = await getIdentraClient(runtime, {
      portalOrigin: config.portalOrigin,
      allowInsecureEnv: resolveIdentraAllowInsecure(config, cfEnv),
      cfEnv,
    })
    const { authorizationUrl, transaction } =
      await client.createLoginTransaction({
        returnTo,
        defaultReturnTo: '/workspace',
        allowedReturnToOrigins: [config.portalOrigin],
        transactionTtlSeconds: DEFAULT_TRANSACTION_TTL_SECONDS,
      })
    await createIdentraAuthTx(db, {
      state: transaction.state,
      purpose: 'login',
      nonce: transaction.nonce,
      codeVerifier: transaction.codeVerifier,
      returnTo,
      initiatorUserId: null,
      createdAt: new Date(transaction.createdAt * 1000),
      expiresAt: new Date(transaction.expiresAt * 1000),
    })
    return sendRedirect(event, authorizationUrl, 302)
  } catch {
    return sendRedirect(event, '/signin?identra_error=callback_failed', 302)
  }
})
