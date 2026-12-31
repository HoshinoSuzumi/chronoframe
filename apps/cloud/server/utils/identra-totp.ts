import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import type { PlatformD1 } from '@chronoframe/platform'

const TOTP_PERIOD_SECONDS = 30
const TOTP_DIGITS = 6
const TOTP_WINDOW = 1
const TWO_FACTOR_MAX_FAILURES = 5
const TWO_FACTOR_LOCKOUT_MS = 15 * 60_000
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const textEncoder = new TextEncoder()

export interface TwoFactorRow {
  id: number
  secret: string
  backup_codes: string
  verified: number | null
  failed_verification_count: number | null
  locked_until: number | null
}

/** Constant-time UTF-16 string comparison without timing leaks on equal-length values. */
export function constantTimeEqualStrings(
  input: string,
  expected: string,
): boolean {
  let diff = input.length ^ expected.length
  const len = expected.length
  for (let i = 0; i < len; i++) {
    diff |= (input.charCodeAt(i) || 0) ^ expected.charCodeAt(i)
  }
  return diff === 0
}

function decodeBase32(encoded: string): Uint8Array<ArrayBuffer> {
  const cleaned = encoded.toUpperCase().replace(/[\s=-]/g, '')
  let bits = 0
  let value = 0
  const out: number[] = []
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!)
    if (idx === -1) {
      throw new Error('Invalid base32 character')
    }
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  const bytes = new Uint8Array(out.length)
  bytes.set(out)
  return bytes
}

function resolveTotpSecretBytes(rawSecret: string): Uint8Array<ArrayBuffer> {
  if (/^base32:/i.test(rawSecret)) {
    return decodeBase32(rawSecret.slice('base32:'.length))
  }
  const encoded = textEncoder.encode(rawSecret)
  const copy = new Uint8Array(encoded.length)
  copy.set(encoded)
  return copy
}

async function generateHotp(
  key: CryptoKey,
  counter: number,
  digits = TOTP_DIGITS,
): Promise<string> {
  const buffer = new ArrayBuffer(8)
  new DataView(buffer).setBigUint64(0, BigInt(counter), false)
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, buffer))
  const offset = digest[digest.length - 1]! & 0x0f
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff)
  return String(binary % 10 ** digits).padStart(digits, '0')
}

/**
 * Pure Web Crypto RFC 6238 TOTP verification matching Better Auth's `@better-auth/utils/otp`
 * (HMAC-SHA1 over raw UTF-8 secret bytes, with `base32:` prefix support, period=30s, digits=6, window=1).
 */
export async function verifyRfc6238Totp(
  secret: string,
  code: string,
  options?: {
    nowMs?: number
    periodSeconds?: number
    digits?: number
    window?: number
  },
): Promise<boolean> {
  const normalized = code.replace(/\s/g, '')
  const digits = options?.digits ?? TOTP_DIGITS
  if (
    !Number.isInteger(digits) ||
    digits <= 0 ||
    normalized.length !== digits ||
    !/^[0-9]+$/.test(normalized)
  ) {
    return false
  }
  const secretBytes = resolveTotpSecretBytes(secret)
  if (secretBytes.length === 0) return false
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  )
  const periodMs = (options?.periodSeconds ?? TOTP_PERIOD_SECONDS) * 1000
  const window = options?.window ?? TOTP_WINDOW
  const counter = Math.floor((options?.nowMs ?? Date.now()) / periodMs)
  let matched = false
  for (let delta = -window; delta <= window; delta++) {
    const candidate = await generateHotp(key, counter + delta, digits)
    if (constantTimeEqualStrings(normalized, candidate)) {
      matched = true
    }
  }
  return matched
}

export async function getTwoFactorRow(
  db: PlatformD1,
  userId: number,
): Promise<TwoFactorRow | null> {
  return db
    .prepare(
      'SELECT id,secret,backup_codes,verified,failed_verification_count,locked_until FROM platform_two_factors WHERE user_id=?',
    )
    .bind(userId)
    .first<TwoFactorRow>()
}

export async function checkTwoFactorLockout(
  db: PlatformD1,
  row: TwoFactorRow,
  nowMs = Date.now(),
): Promise<{ locked: boolean }> {
  if (!row.locked_until) return { locked: false }
  const lockedUntilMs = Number(row.locked_until)
  if (Number.isFinite(lockedUntilMs) && lockedUntilMs > nowMs) {
    return { locked: true }
  }
  await db
    .prepare(
      'UPDATE platform_two_factors SET failed_verification_count=0,locked_until=NULL WHERE id=? AND locked_until<=?',
    )
    .bind(row.id, nowMs)
    .run()
  return { locked: false }
}

export async function recordTwoFactorClaimFailure(
  db: PlatformD1,
  rowId: number,
  nowMs = Date.now(),
): Promise<void> {
  const updated = await db
    .prepare(
      'UPDATE platform_two_factors SET failed_verification_count=COALESCE(failed_verification_count,0)+1 WHERE id=? RETURNING failed_verification_count',
    )
    .bind(rowId)
    .first<{ failed_verification_count: number }>()
  if (updated && updated.failed_verification_count >= TWO_FACTOR_MAX_FAILURES) {
    await db
      .prepare(
        'UPDATE platform_two_factors SET locked_until=? WHERE id=? AND failed_verification_count>=?',
      )
      .bind(nowMs + TWO_FACTOR_LOCKOUT_MS, rowId, TWO_FACTOR_MAX_FAILURES)
      .run()
  }
}

export async function resetTwoFactorClaimFailures(
  db: PlatformD1,
  rowId: number,
): Promise<void> {
  await db
    .prepare(
      'UPDATE platform_two_factors SET failed_verification_count=0,locked_until=NULL WHERE id=?',
    )
    .bind(rowId)
    .run()
}

export async function verifyIdentraClaimTotp(
  db: PlatformD1,
  row: TwoFactorRow,
  secretKey: Parameters<typeof symmetricDecrypt>[0]['key'],
  code: string,
  nowMs = Date.now(),
): Promise<{ ok: boolean; locked?: boolean }> {
  if (row.verified !== 1) return { ok: false }
  const lock = await checkTwoFactorLockout(db, row, nowMs)
  if (lock.locked) return { ok: false, locked: true }
  let decrypted: string
  try {
    decrypted = await symmetricDecrypt({ key: secretKey, data: row.secret })
  } catch {
    return { ok: false }
  }
  const ok = await verifyRfc6238Totp(decrypted, code, { nowMs })
  if (!ok) {
    await recordTwoFactorClaimFailure(db, row.id, nowMs)
    return { ok: false }
  }
  await resetTwoFactorClaimFailures(db, row.id)
  return { ok: true }
}

export interface PreparedClaimBackupCode {
  ok: true
  rowId: number
  previousBackupCodes: string
  nextBackupCodes: string
}

export async function prepareIdentraClaimBackupCode(
  db: PlatformD1,
  row: TwoFactorRow,
  secretKey: Parameters<typeof symmetricDecrypt>[0]['key'],
  code: string,
  nowMs = Date.now(),
): Promise<PreparedClaimBackupCode | { ok: false; locked?: boolean }> {
  const lock = await checkTwoFactorLockout(db, row, nowMs)
  if (lock.locked) return { ok: false, locked: true }
  const trimmed = code.trim()
  if (!trimmed || trimmed.length > 64) {
    await recordTwoFactorClaimFailure(db, row.id, nowMs)
    return { ok: false }
  }
  let codes: unknown
  try {
    const raw = await symmetricDecrypt({
      key: secretKey,
      data: row.backup_codes,
    })
    codes = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (!Array.isArray(codes)) return { ok: false }
  let matchedIndex = -1
  for (let i = 0; i < codes.length; i++) {
    const candidate = codes[i]
    if (
      typeof candidate === 'string' &&
      constantTimeEqualStrings(trimmed, candidate) &&
      matchedIndex === -1
    ) {
      matchedIndex = i
    }
  }
  if (matchedIndex === -1) {
    await recordTwoFactorClaimFailure(db, row.id, nowMs)
    return { ok: false }
  }
  const remaining = codes.filter(
    (entry, index): entry is string =>
      typeof entry === 'string' && index !== matchedIndex,
  )
  const nextBackupCodes = await symmetricEncrypt({
    key: secretKey,
    data: JSON.stringify(remaining),
  })
  return {
    ok: true,
    rowId: row.id,
    previousBackupCodes: row.backup_codes,
    nextBackupCodes,
  }
}

/**
 * Atomically consumes a validated recovery code and pending onboarding claim token
 * in a single D1 transaction. Because `nextBackupCodes` carries a fresh random IV,
 * cross-guarding both statements via `EXISTS` guarantees that if either precondition
 * (backup-code CAS, unexpired unconsumed token, or active/unbound link eligibility)
 * fails, neither record is modified.
 */
export async function consumeIdentraPendingOnboardingWithBackupCode(
  db: PlatformD1,
  input: {
    token: string
    issuer: string
    subject: string
    conflictUserId: number
    securityVersion: number
    backupRowId: number
    previousBackupCodes: string
    nextBackupCodes: string
    nowIso?: string | number | Date
  },
): Promise<{ ok: boolean }> {
  const now =
    input.nowIso === undefined
      ? new Date().toISOString()
      : input.nowIso instanceof Date
        ? input.nowIso.toISOString()
        : new Date(input.nowIso).toISOString()
  const securityVersion = Math.max(0, Math.trunc(input.securityVersion))
  const results = await db.batch([
    db
      .prepare(
        `UPDATE platform_two_factors
         SET backup_codes=?,failed_verification_count=0,locked_until=NULL
         WHERE id=? AND backup_codes=?
           AND EXISTS (
             SELECT 1 FROM identra_pending_onboarding
             WHERE token=? AND consumed_at IS NULL AND expires_at>?
           )
           AND NOT EXISTS (
             SELECT 1 FROM identra_identity_links
             WHERE issuer=? AND user_id=? AND subject<>?
           )
           AND NOT EXISTS (
             SELECT 1 FROM identra_identity_links
             WHERE issuer=? AND subject=?
               AND (user_id<>? OR status<>'active' OR last_security_version>?)
           )`,
      )
      .bind(
        input.nextBackupCodes,
        input.backupRowId,
        input.previousBackupCodes,
        input.token,
        now,
        input.issuer,
        input.conflictUserId,
        input.subject,
        input.issuer,
        input.subject,
        input.conflictUserId,
        securityVersion,
      ),
    db
      .prepare(
        `UPDATE identra_pending_onboarding
         SET consumed_at=?
         WHERE token=? AND consumed_at IS NULL AND expires_at>?
           AND EXISTS (
             SELECT 1 FROM platform_two_factors
             WHERE id=? AND backup_codes=?
           )`,
      )
      .bind(now, input.token, now, input.backupRowId, input.nextBackupCodes),
  ])
  return {
    ok: results[0]?.meta.changes === 1 && results[1]?.meta.changes === 1,
  }
}

export async function verifyIdentraClaimBackupCode(
  db: PlatformD1,
  row: TwoFactorRow,
  secretKey: Parameters<typeof symmetricDecrypt>[0]['key'],
  code: string,
  nowMs = Date.now(),
): Promise<{ ok: boolean; locked?: boolean }> {
  const prepared = await prepareIdentraClaimBackupCode(
    db,
    row,
    secretKey,
    code,
    nowMs,
  )
  if (!prepared.ok) return prepared
  const consumed = await db
    .prepare(
      'UPDATE platform_two_factors SET backup_codes=?,failed_verification_count=0,locked_until=NULL WHERE id=? AND backup_codes=? RETURNING id',
    )
    .bind(
      prepared.nextBackupCodes,
      prepared.rowId,
      prepared.previousBackupCodes,
    )
    .first<{ id: number }>()
  if (!consumed) return { ok: false }
  return { ok: true }
}
