import {
  identraSecretCipher,
  identraSsoEndpoints,
} from '@chronoframe/contracts/identra-sso'
import {
  getIdentraSessionMeta,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { getCookie, getRequestHeaders } from 'h3'
import {
  platformDatabase,
  platformPortalOrigin,
} from '../../../../../shared/platform/runtime'
import { cloudAccount } from '../../../utils/cloud-account'
import {
  defineIdentraHandler,
  getIdentraClient,
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
} from '../../../utils/identra'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  platformPortalOrigin(event, config.portalOrigin, true)

  if (!getCookie(event, '__Host-chronoframe-auth')) {
    return { endSessionUrl: null as string | null }
  }

  const db = platformDatabase(event)
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined
  const encryptionSecret = resolveIdentraEncryptionSecret(config, cfEnv)
  const runtime = await identraSsoRuntimeConfig(db, encryptionSecret)
  if (!runtime.isRuntimeConfigured || runtime.mode !== 'primary') {
    return { endSessionUrl: null as string | null }
  }

  const auth = await cloudAccount(event)
  const current = await auth.api.getSession({
    headers: new Headers(getRequestHeaders(event) as HeadersInit),
  })
  if (!current?.session?.id) {
    return { endSessionUrl: null as string | null }
  }

  const meta = await getIdentraSessionMeta(db, current.session.id)
  if (!meta || meta.issuer !== runtime.issuerUrl) {
    return { endSessionUrl: null as string | null }
  }

  let idTokenHint: string | undefined
  if (meta.idTokenHintEnc) {
    try {
      const cipher = await identraSecretCipher(encryptionSecret)
      const decrypted = (await cipher.decrypt(meta.idTokenHintEnc)).trim()
      if (decrypted) idTokenHint = decrypted
    } catch {
      // Omit unreadable id_token_hint without blocking RP-initiated logout.
    }
  }

  const { postLogoutRedirectUri } = identraSsoEndpoints(config.portalOrigin)

  try {
    const client = await getIdentraClient(runtime, {
      portalOrigin: config.portalOrigin,
      allowInsecureEnv: resolveIdentraAllowInsecure(config, cfEnv),
      cfEnv,
    })
    const endSessionUrl = await client.buildEndSessionUrl({
      ...(idTokenHint ? { idTokenHint } : {}),
      postLogoutRedirectUri,
    })
    return { endSessionUrl }
  } catch {
    const fallback = new URL(`${runtime.issuerUrl}/api/auth/oauth2/end-session`)
    fallback.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri)
    if (idTokenHint) {
      fallback.searchParams.set('id_token_hint', idTokenHint)
    }
    return { endSessionUrl: fallback.toString() }
  }
})
