import {
  resolveIdentraExternalAvatarUrl,
  type IdentraLinkStatusDto,
} from '@chronoframe/contracts/identra-sso'
import {
  getIdentraIdentityLinkByUserId,
  identraSsoRuntimeConfig,
} from '@chronoframe/platform/identra-sso'
import { hasAlternativeLoginMethodForIdentra } from '../../../../../../../packages/platform/src/account-connections'
import { requirePlatformSession } from '../../../../../../shared/platform/context'
import { platformDatabase } from '../../../../../../shared/platform/runtime'
import {
  defineIdentraHandler,
  resolveIdentraEncryptionSecret,
} from '../../../../utils/identra'

export default defineIdentraHandler(async (event) => {
  const config = useRuntimeConfig(event).platform
  const session = await requirePlatformSession(event, config)
  const db = platformDatabase(event)
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined

  const [runtime, hasAlternativeLogin, credential] = await Promise.all([
    identraSsoRuntimeConfig(db, resolveIdentraEncryptionSecret(config, cfEnv)),
    hasAlternativeLoginMethodForIdentra(
      db,
      config.storageSecret,
      session.userId,
    ),
    db
      .prepare(
        "SELECT 1 AS ok FROM platform_accounts WHERE user_id=? AND provider_id='credential' AND password IS NOT NULL AND password<>'' LIMIT 1",
      )
      .bind(session.userId)
      .first<{ ok: number }>(),
  ])

  const link = runtime.isRuntimeConfigured
    ? await getIdentraIdentityLinkByUserId(
        db,
        runtime.issuerUrl,
        session.userId,
      )
    : null

  const statusDto: IdentraLinkStatusDto & {
    configured: boolean
    mode: 'optional' | 'primary'
    hasLocalPassword: boolean
  } = {
    configured: runtime.isRuntimeConfigured,
    enabled: runtime.isRuntimeConfigured,
    mode: runtime.isRuntimeConfigured ? runtime.mode : 'optional',
    buttonLabel: runtime.buttonLabel,
    linked: Boolean(link),
    status: link?.status ?? null,
    issuer:
      link?.issuer ?? (runtime.isRuntimeConfigured ? runtime.issuerUrl : null),
    subject: link?.subject ?? null,
    externalEmail: link?.externalEmail ?? null,
    externalEmailVerified: link?.externalEmailVerified ?? false,
    externalName: link?.externalName ?? null,
    externalAvatarUrl: link
      ? resolveIdentraExternalAvatarUrl(
          link.issuer,
          link.subject,
          link.externalAvatarUrl,
        )
      : null,
    linkedAt: link?.linkedAt ?? null,
    accountPortalUrl:
      runtime.isRuntimeConfigured && runtime.issuerUrl
        ? `${runtime.issuerUrl}/account`
        : null,
    canUnlink: link ? hasAlternativeLogin : false,
    unlinkBlockedReason:
      link && !hasAlternativeLogin ? 'last_login_method' : null,
    hasLocalPassword: Boolean(credential?.ok),
  }

  return statusDto
})
