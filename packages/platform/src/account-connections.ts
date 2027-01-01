import type { PlatformD1 } from './index.ts'
import { SOCIAL_LOGIN_PROVIDERS } from '../../contracts/src/social-login.ts'
import { identraSsoRuntimeConfig } from './identra-sso.ts'
import { socialLoginProviders } from './social-login.ts'
export type LinkedLoginAccount = {
  id: string
  provider: string
  username: string | null
  canUnlink: boolean
}
type AccountRow = {
  id: number
  provider: string
  username: string | null
  hasPassword: number
}
async function accounts(db: PlatformD1, userId: number) {
  const row = await db
    .prepare(
      "SELECT COALESCE(json_group_array(json_object('id',id,'provider',provider_id,'username',provider_username,'hasPassword',CASE WHEN password IS NOT NULL AND password<>'' THEN 1 ELSE 0 END)), '[]') AS items FROM (SELECT id,provider_id,provider_username,password FROM platform_accounts WHERE user_id=? ORDER BY id)",
    )
    .bind(userId)
    .first<{ items: string }>()
  return JSON.parse(row?.items ?? '[]') as AccountRow[]
}
async function hasActiveIdentraIdentity(
  db: PlatformD1,
  secret: string,
  userId: number,
) {
  const runtime = await identraSsoRuntimeConfig(db, secret)
  if (!runtime.isRuntimeConfigured) return false
  try {
    const row = await db
      .prepare(
        "SELECT 1 AS ok FROM identra_identity_links WHERE issuer=? AND user_id=? AND status='active' LIMIT 1",
      )
      .bind(runtime.issuerUrl, userId)
      .first<{ ok: number }>()
    return !!row
  } catch {
    return false
  }
}
async function hasPasskey(db: PlatformD1, userId: number) {
  const row = await db
    .prepare('SELECT 1 AS ok FROM platform_passkeys WHERE user_id=? LIMIT 1')
    .bind(userId)
    .first<{ ok: number }>()
  return !!row
}
export async function accountConnections(
  db: PlatformD1,
  secret: string,
  userId: number,
  identraSecret = secret,
) {
  const enabled = Object.keys(await socialLoginProviders(db, secret))
  const [linked, hasActiveIdentra, hasUserPasskey] = await Promise.all([
    accounts(db, userId),
    hasActiveIdentraIdentity(db, identraSecret, userId),
    hasPasskey(db, userId),
  ])
  const usable = (account: AccountRow) =>
    account.provider === 'credential'
      ? !!account.hasPassword
      : enabled.includes(account.provider)
  return {
    providers: SOCIAL_LOGIN_PROVIDERS.filter((p) => enabled.includes(p.id)).map(
      (p) => ({ id: p.id, name: p.name, icon: p.icon }),
    ),
    accounts: linked
      .filter((a) => a.provider !== 'credential')
      .map((a) => ({
        id: String(a.id),
        provider: a.provider,
        username: a.username,
        canUnlink:
          hasActiveIdentra ||
          hasUserPasskey ||
          linked.some((other) => other.id !== a.id && usable(other)),
      })),
  }
}
/** Checks whether a user has a usable non-Identra sign-in method (password, enabled social provider, or passkey). */
export async function hasAlternativeLoginMethodForIdentra(
  db: PlatformD1,
  storageSecret: string,
  userId: number,
): Promise<boolean> {
  const enabled = Object.keys(await socialLoginProviders(db, storageSecret))
  const placeholders = enabled.map(() => '?').join(',') || 'NULL'
  const row = await db
    .prepare(
      `SELECT 1 AS ok WHERE
        EXISTS (
          SELECT 1 FROM platform_accounts a
          WHERE a.user_id=? AND (
            (a.provider_id='credential' AND a.password IS NOT NULL AND a.password<>'')
            OR (a.provider_id IN (${placeholders}) AND EXISTS (
              SELECT 1 FROM platform_social_login_providers p
              WHERE p.provider=a.provider_id AND p.client_id<>'' AND p.credentials_ciphertext<>''
            ))
          )
        )
        OR EXISTS (SELECT 1 FROM platform_passkeys pk WHERE pk.user_id=?)`,
    )
    .bind(userId, ...enabled, userId)
    .first<{ ok: number }>()
  return !!row
}
/** One atomic delete preserves another usable login method even for simultaneous unlink requests. */
export async function unlinkLoginAccount(
  db: PlatformD1,
  secret: string,
  userId: number,
  id: unknown,
  identraSecret = secret,
) {
  if (
    typeof id !== 'string' ||
    !/^[1-9][0-9]{0,15}$/.test(id) ||
    !Number.isSafeInteger(Number(id))
  )
    return false
  const [enabled, identraRuntime] = await Promise.all([
    socialLoginProviders(db, secret).then((providers) =>
      Object.keys(providers),
    ),
    identraSsoRuntimeConfig(db, identraSecret),
  ])
  const placeholders = enabled.map(() => '?').join(',') || 'NULL'
  const identraIssuer = identraRuntime.isRuntimeConfigured
    ? identraRuntime.issuerUrl
    : null
  const identraGuard = identraIssuer
    ? `OR EXISTS (
         SELECT 1 FROM identra_identity_links l
         JOIN identra_sso_config c ON c.id='default'
         WHERE l.user_id=? AND l.issuer=? AND l.status='active'
           AND c.enabled=1 AND RTRIM(c.issuer_url,'/')=?
           AND c.client_id<>'' AND c.client_secret_enc<>''
       )`
    : ''
  const bindValues: (string | number | null)[] = [
    Number(id),
    userId,
    userId,
    ...enabled,
    userId,
  ]
  if (identraIssuer) {
    bindValues.push(userId, identraIssuer, identraIssuer)
  }
  const row = await db
    .prepare(
      `DELETE FROM platform_accounts
       WHERE id=? AND user_id=? AND provider_id<>'credential'
       AND (
         EXISTS (
           SELECT 1 FROM platform_accounts other
           WHERE other.user_id=? AND other.id<>platform_accounts.id
           AND (
             (other.provider_id='credential' AND other.password IS NOT NULL AND other.password<>'')
             OR (other.provider_id IN (${placeholders}) AND EXISTS (
               SELECT 1 FROM platform_social_login_providers p
               WHERE p.provider=other.provider_id AND p.client_id<>'' AND p.credentials_ciphertext<>''
             ))
           )
         )
         OR EXISTS (SELECT 1 FROM platform_passkeys pk WHERE pk.user_id=?)
         ${identraGuard}
       ) RETURNING id`,
    )
    .bind(...bindValues)
    .first<{ id: number }>()
  return !!row
}
