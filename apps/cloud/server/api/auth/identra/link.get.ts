import { DEFAULT_TRANSACTION_TTL_SECONDS } from '@uniiem/identra/constants'
import {
  createIdentraAuthTx,
  getIdentraIdentityLinkByUserId,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { getQuery, sendRedirect } from 'h3'
import { requirePlatformSession } from '../../../../../shared/platform/context'
import { platformDatabase } from '../../../../../shared/platform/runtime'
import {
  appendQueryBeforeHash,
  defineIdentraHandler,
  getIdentraClient,
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
  sanitizeIdentraReturnTo,
  setIdentraTxBindingCookie,
} from '../../../utils/identra'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  const session = await requirePlatformSession(event, config)
  const db = platformDatabase(event)
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const query = getQuery(event)
  const returnTo = sanitizeIdentraReturnTo(
    query.returnTo ?? query.next,
    config.portalOrigin,
    '/account#security',
  )

  const encryptionSecret = resolveIdentraEncryptionSecret(config, cfEnv)
  const runtime = await identraSsoRuntimeConfig(db, encryptionSecret)
  if (!runtime.isRuntimeConfigured) {
    return sendRedirect(
      event,
      appendQueryBeforeHash(returnTo, 'identra_error', 'sso_disabled'),
      302,
    )
  }

  const existing = await getIdentraIdentityLinkByUserId(
    db,
    runtime.issuerUrl,
    session.userId,
  )
  if (existing?.status === 'active') {
    return sendRedirect(
      event,
      appendQueryBeforeHash(returnTo, 'identra_error', 'already_linked'),
      302,
    )
  }
  if (existing?.status === 'frozen') {
    return sendRedirect(
      event,
      appendQueryBeforeHash(returnTo, 'identra_error', 'account_frozen'),
      302,
    )
  }

  try {
    const client = await getIdentraClient(runtime, {
      portalOrigin: config.portalOrigin,
      allowInsecureEnv: resolveIdentraAllowInsecure(config, cfEnv),
      cfEnv,
    })
    const { authorizationUrl, transaction } =
      await client.createLoginTransaction({
        returnTo,
        defaultReturnTo: '/account#security',
        allowedReturnToOrigins: [config.portalOrigin],
        transactionTtlSeconds: DEFAULT_TRANSACTION_TTL_SECONDS,
      })
    const txBindingSecret = config.secret?.trim() || encryptionSecret
    await createIdentraAuthTx(db, {
      state: transaction.state,
      purpose: 'link',
      nonce: transaction.nonce,
      codeVerifier: transaction.codeVerifier,
      returnTo,
      initiatorUserId: session.userId,
      createdAt: new Date(transaction.createdAt * 1000),
      expiresAt: new Date(transaction.expiresAt * 1000),
    })
    await setIdentraTxBindingCookie(event, txBindingSecret, {
      state: transaction.state,
      purpose: 'link',
      maxAgeSeconds: DEFAULT_TRANSACTION_TTL_SECONDS,
    })
    return sendRedirect(event, authorizationUrl, 302)
  } catch {
    return sendRedirect(
      event,
      appendQueryBeforeHash(returnTo, 'identra_error', 'callback_failed'),
      302,
    )
  }
})
