import {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  IDENTRA_WEBHOOK_HEADERS,
} from '@uniiem/identra/constants'
import { IdentraWebhookError } from '@uniiem/identra/errors'
import {
  evaluateSecurityEventOrdering,
  verifySecurityWebhookRequest,
  type SecurityEventPayload,
} from '@uniiem/identra/webhooks'
import { normalizeIdentraIssuerUrl } from '@chronoframe/contracts/identra-sso'
import type { D1Statement, PlatformD1 } from '@chronoframe/platform'
import {
  getIdentraIdentityLinkBySubject,
  hasIdentraProcessedEvent,
  prepareIdentraGrantRevocationFence,
  prepareIdentraSidRevocationFence,
  prepareIdentraSubjectCutoffFence,
  prepareIdentraSubjectVersionFence,
  recordIdentraProcessedEvent,
} from '@chronoframe/platform/identra-sso'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export const IDENTRA_PRODUCT_SLUG = 'chronoframe'
const MAX_WEBHOOK_CLOCK_TOLERANCE_SECONDS = 60

export class IdentraWebhookHttpError extends Error {
  statusCode: number
  code: string
  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'IdentraWebhookHttpError'
    this.statusCode = statusCode
    this.code = code
  }
}

export type VerifiedIdentraWebhookUnion =
  | {
      kind: 'security_event'
      event: SecurityEventPayload
    }
  | {
      kind: 'webhook_test'
      jti: string
      issuer: string
      timestamp: number
    }

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

async function computeHmacSha256Hex(
  secret: string,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payload))
  return Array.from(new Uint8Array(sig), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

function parseSignatureHeader(header: string | null): {
  timestamp: number
  signatures: string[]
} {
  if (!header || !header.trim()) {
    throw new IdentraWebhookHttpError(
      401,
      'missing_signature',
      'Missing webhook signature header',
    )
  }
  let timestamp: number | null = null
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const val = trimmed.slice(eqIdx + 1).trim()
    if (key === 't') {
      if (!/^\d+$/.test(val)) {
        throw new IdentraWebhookHttpError(
          401,
          'malformed_signature',
          'Malformed webhook signature timestamp',
        )
      }
      timestamp = Number(val)
    } else if (key === 'v1') {
      if (!/^[0-9a-f]{64}$/i.test(val)) {
        throw new IdentraWebhookHttpError(
          401,
          'malformed_signature',
          'Malformed webhook signature digest',
        )
      }
      signatures.push(val.toLowerCase())
    }
  }
  if (
    timestamp === null ||
    !Number.isSafeInteger(timestamp) ||
    signatures.length === 0
  ) {
    throw new IdentraWebhookHttpError(
      401,
      'malformed_signature',
      'Malformed webhook signature header',
    )
  }
  return { timestamp, signatures }
}

/**
 * Pure Web Crypto HMAC-SHA256 verification fallback for Identra's `webhook.test` probe
 * (which published `@uniiem/identra@0.1.0` rejects with `INVALID_PAYLOAD`).
 */
export async function verifyWebhookTestPayload(options: {
  rawText: string
  headers: Headers
  webhookSecrets: readonly string[]
  expectedIssuer: string
  expectedAudiences: readonly string[]
  toleranceSeconds?: number
  clockToleranceSeconds?: number
  nowSeconds?: number
}): Promise<{
  kind: 'webhook_test'
  jti: string
  issuer: string
  timestamp: number
}> {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  const toleranceSeconds =
    options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS
  const clockToleranceSeconds =
    options.clockToleranceSeconds ?? MAX_WEBHOOK_CLOCK_TOLERANCE_SECONDS

  const { timestamp, signatures } = parseSignatureHeader(
    options.headers.get(IDENTRA_WEBHOOK_HEADERS.SIGNATURE),
  )

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new IdentraWebhookHttpError(
      401,
      'timestamp_out_of_range',
      'Webhook timestamp outside replay window',
    )
  }

  const signedPayload = `${timestamp}.${options.rawText}`
  let signatureMatched = false
  for (const secret of options.webhookSecrets) {
    const expectedHex = await computeHmacSha256Hex(secret, signedPayload)
    for (const candidate of signatures) {
      if (constantTimeEqualHex(candidate, expectedHex)) {
        signatureMatched = true
      }
    }
  }
  if (!signatureMatched) {
    throw new IdentraWebhookHttpError(
      401,
      'invalid_signature',
      'Invalid webhook signature',
    )
  }

  let payload: Record<string, unknown>
  try {
    const parsed = JSON.parse(options.rawText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Not an object')
    }
    payload = parsed as Record<string, unknown>
  } catch {
    throw new IdentraWebhookHttpError(
      400,
      'invalid_payload',
      'Invalid webhook JSON payload',
    )
  }

  if (payload.type !== 'webhook.test') {
    throw new IdentraWebhookHttpError(
      400,
      'invalid_payload',
      'Unsupported webhook event type',
    )
  }
  if (typeof payload.jti !== 'string' || !payload.jti.startsWith('evt_')) {
    throw new IdentraWebhookHttpError(
      400,
      'invalid_payload',
      'Invalid webhook event ID',
    )
  }

  let normalizedIss = ''
  let normalizedExpected = ''
  try {
    normalizedIss =
      typeof payload.iss === 'string'
        ? normalizeIdentraIssuerUrl(payload.iss)
        : ''
    normalizedExpected = normalizeIdentraIssuerUrl(options.expectedIssuer)
  } catch {
    throw new IdentraWebhookHttpError(
      401,
      'issuer_mismatch',
      'Webhook issuer mismatch',
    )
  }
  if (!normalizedIss || normalizedIss !== normalizedExpected) {
    throw new IdentraWebhookHttpError(
      401,
      'issuer_mismatch',
      'Webhook issuer mismatch',
    )
  }

  if (
    typeof payload.aud !== 'string' ||
    !options.expectedAudiences.includes(payload.aud)
  ) {
    throw new IdentraWebhookHttpError(
      401,
      'audience_mismatch',
      'Webhook audience mismatch',
    )
  }

  if (
    typeof payload.exp !== 'number' ||
    !Number.isInteger(payload.exp) ||
    payload.exp + clockToleranceSeconds < nowSeconds
  ) {
    throw new IdentraWebhookHttpError(
      401,
      'event_expired',
      'Webhook event expired',
    )
  }

  const headerEventId = options.headers.get(IDENTRA_WEBHOOK_HEADERS.EVENT_ID)
  if (headerEventId && headerEventId.trim() !== payload.jti) {
    throw new IdentraWebhookHttpError(
      400,
      'header_mismatch',
      'Webhook event ID header mismatch',
    )
  }
  const headerTimestamp = options.headers.get(IDENTRA_WEBHOOK_HEADERS.TIMESTAMP)
  if (headerTimestamp && headerTimestamp.trim() !== String(timestamp)) {
    throw new IdentraWebhookHttpError(
      400,
      'header_mismatch',
      'Webhook timestamp header mismatch',
    )
  }
  const headerEventType = options.headers.get(
    IDENTRA_WEBHOOK_HEADERS.EVENT_TYPE,
  )
  if (headerEventType && headerEventType.trim() !== 'webhook.test') {
    throw new IdentraWebhookHttpError(
      400,
      'header_mismatch',
      'Webhook event type header mismatch',
    )
  }

  return {
    kind: 'webhook_test',
    jti: payload.jti,
    issuer: normalizedIss,
    timestamp,
  }
}

function mapSdkWebhookErrorStatus(err: IdentraWebhookError): number {
  switch (err.code) {
    case 'MISSING_RAW_BODY':
    case 'INVALID_PAYLOAD':
    case 'HEADER_MISMATCH':
      return 400
    default:
      return 401
  }
}

export async function verifyIdentraWebhookWithTestFallback(options: {
  rawBytes: Uint8Array<ArrayBuffer>
  requestUrl: string
  headers: Headers
  webhookSecrets: readonly string[]
  expectedIssuer: string
  clientId: string
  nowSeconds?: number
}): Promise<VerifiedIdentraWebhookUnion> {
  const expectedAudiences = [options.clientId, IDENTRA_PRODUCT_SLUG]
  const verifyReq = new Request(options.requestUrl, {
    method: 'POST',
    headers: options.headers,
    body: options.rawBytes,
  })
  try {
    const verified = await verifySecurityWebhookRequest(verifyReq, {
      secret: options.webhookSecrets,
      expectedIssuer: options.expectedIssuer,
      expectedAudience: expectedAudiences,
      clockToleranceSeconds: MAX_WEBHOOK_CLOCK_TOLERANCE_SECONDS,
      ...(options.nowSeconds !== undefined
        ? { nowSeconds: options.nowSeconds }
        : {}),
    })
    return { kind: 'security_event', event: verified.event }
  } catch (err) {
    if (err instanceof IdentraWebhookError && err.code === 'INVALID_PAYLOAD') {
      let rawText = ''
      let maybeTest = false
      try {
        rawText = textDecoder.decode(options.rawBytes)
        const parsed = JSON.parse(rawText) as { type?: unknown }
        maybeTest = parsed?.type === 'webhook.test'
      } catch {
        maybeTest = false
      }
      if (maybeTest) {
        return verifyWebhookTestPayload({
          rawText,
          headers: options.headers,
          webhookSecrets: options.webhookSecrets,
          expectedIssuer: options.expectedIssuer,
          expectedAudiences,
          clockToleranceSeconds: MAX_WEBHOOK_CLOCK_TOLERANCE_SECONDS,
          nowSeconds: options.nowSeconds,
        })
      }
    }
    if (err instanceof IdentraWebhookError) {
      throw new IdentraWebhookHttpError(
        mapSdkWebhookErrorStatus(err),
        err.code.toLowerCase(),
        'Webhook verification failed',
      )
    }
    throw new IdentraWebhookHttpError(
      400,
      'invalid_request',
      'Webhook verification failed',
    )
  }
}

function toIsoTimestamp(value?: string | number | Date): string {
  const date =
    value === undefined
      ? new Date()
      : value instanceof Date
        ? value
        : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid timestamp value')
  }
  return date.toISOString()
}

function appendRevokeBySubjectStatements(
  db: PlatformD1,
  statements: D1Statement[],
  issuer: string,
  subject: string,
): void {
  if (!subject) return
  statements.push(
    db
      .prepare(
        'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND subject=?)',
      )
      .bind(issuer, subject),
    db
      .prepare(
        'DELETE FROM identra_session_meta WHERE issuer=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .bind(issuer, subject),
  )
}

function appendRevokeBySidStatements(
  db: PlatformD1,
  statements: D1Statement[],
  issuer: string,
  identraSid: string,
  subject: string,
): void {
  if (!identraSid) return
  statements.push(
    db
      .prepare(
        'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND subject=?)',
      )
      .bind(issuer, identraSid, subject),
    db
      .prepare(
        'DELETE FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .bind(issuer, identraSid, subject),
  )
}

function appendVersionedRevokeBySubjectStatements(
  db: PlatformD1,
  statements: D1Statement[],
  issuer: string,
  subject: string,
  eventSecurityVersion: number,
): void {
  if (!subject) return
  if (eventSecurityVersion <= 0) {
    appendRevokeBySubjectStatements(db, statements, issuer, subject)
    return
  }
  statements.push(
    db
      .prepare(
        `DELETE FROM platform_auth_sessions
         WHERE id IN (
           SELECT session_id FROM identra_session_meta
           WHERE issuer=? AND subject=?
             AND (security_version=0 OR security_version<?)
         )`,
      )
      .bind(issuer, subject, eventSecurityVersion),
    db
      .prepare(
        'DELETE FROM identra_session_meta WHERE issuer=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .bind(issuer, subject),
  )
}

function appendVersionedRevokeByLinkUserStatements(
  db: PlatformD1,
  statements: D1Statement[],
  issuer: string,
  subject: string,
  eventSecurityVersion: number,
  userId?: number | null,
): void {
  if (eventSecurityVersion <= 0) {
    statements.push(
      db
        .prepare(
          'DELETE FROM platform_auth_sessions WHERE user_id IN (SELECT user_id FROM identra_identity_links WHERE issuer=? AND subject=?)',
        )
        .bind(issuer, subject),
    )
    if (userId != null) {
      statements.push(
        db
          .prepare('DELETE FROM platform_auth_sessions WHERE user_id=?')
          .bind(userId),
      )
    }
    statements.push(
      db.prepare(
        'DELETE FROM identra_session_meta WHERE NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      ),
    )
    return
  }
  // Per-session versioned deletion: revokes local, older (< eventSecurityVersion),
  // and unversioned (0) sessions even if the link already advanced (e.g. via
  // `user.email_changed`), while preserving Identra sessions at or above
  // `eventSecurityVersion`.
  statements.push(
    db
      .prepare(
        `DELETE FROM platform_auth_sessions
         WHERE (
           user_id IN (
             SELECT user_id FROM identra_identity_links
             WHERE issuer=? AND subject=?
           )
           OR (? IS NOT NULL AND user_id=?)
         )
         AND NOT EXISTS (
           SELECT 1 FROM identra_session_meta m
           WHERE m.session_id=platform_auth_sessions.id
             AND m.issuer=? AND m.subject=?
             AND m.security_version>=?
         )`,
      )
      .bind(
        issuer,
        subject,
        userId ?? null,
        userId ?? null,
        issuer,
        subject,
        eventSecurityVersion,
      ),
    db.prepare(
      'DELETE FROM identra_session_meta WHERE NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
    ),
  )
}

function appendVersionedInvalidatePendingOnboardingStatements(
  db: PlatformD1,
  statements: D1Statement[],
  issuer: string,
  subject: string,
  nowIso: string,
  eventSecurityVersion: number,
): void {
  if (!subject) return
  if (eventSecurityVersion <= 0) {
    appendInvalidatePendingOnboardingStatements(
      db,
      statements,
      issuer,
      subject,
      nowIso,
    )
    return
  }
  statements.push(
    db
      .prepare(
        `UPDATE identra_pending_onboarding
         SET consumed_at=?
         WHERE issuer=? AND subject=? AND consumed_at IS NULL
           AND (security_version=0 OR security_version<?)`,
      )
      .bind(nowIso, issuer, subject, eventSecurityVersion),
  )
}

function appendInvalidatePendingOnboardingStatements(
  db: PlatformD1,
  statements: D1Statement[],
  issuer: string,
  subject: string,
  nowIso: string,
  identraSid?: string | null,
): void {
  if (!subject) return
  if (identraSid) {
    statements.push(
      db
        .prepare(
          'UPDATE identra_pending_onboarding SET consumed_at=? WHERE issuer=? AND subject=? AND identra_sid=? AND consumed_at IS NULL',
        )
        .bind(nowIso, issuer, subject, identraSid),
    )
    return
  }
  statements.push(
    db
      .prepare(
        'UPDATE identra_pending_onboarding SET consumed_at=? WHERE issuer=? AND subject=? AND consumed_at IS NULL',
      )
      .bind(nowIso, issuer, subject),
  )
}

export async function applyIdentraWebhookResult(
  db: PlatformD1,
  issuer: string,
  verified: VerifiedIdentraWebhookUnion,
  nowIso?: string | number | Date,
): Promise<{
  ok: true
  eventType: string
  deduplicated?: boolean
  ignoredStale?: boolean
}> {
  const now = toIsoTimestamp(nowIso)
  if (verified.kind === 'webhook_test') {
    const { inserted } = await recordIdentraProcessedEvent(db, {
      eventId: `wh:${verified.jti}`,
      eventType: 'webhook.test',
      issuer,
      processedAt: now,
    })
    return {
      ok: true,
      ...(inserted ? {} : { deduplicated: true }),
      eventType: 'webhook.test',
    }
  }

  const event = verified.event
  const eventId = `wh:${event.jti}`
  if (await hasIdentraProcessedEvent(db, eventId)) {
    return {
      ok: true,
      deduplicated: true,
      eventType: event.type,
    }
  }

  const link = await getIdentraIdentityLinkBySubject(db, issuer, event.sub)
  const decision = evaluateSecurityEventOrdering(
    event,
    link?.lastSecurityVersion ?? null,
  )
  if (decision.action === 'ignore_stale') {
    // Stale revocation events (`user.sessions_revoked`, `user.frozen`,
    // `user.deletion_requested`, `user.deleted`) must NOT revert link status or
    // `last_security_version`, but still atomically persist the monotonic subject
    // fence and revoke sessions/claims below `event.securityVersion` (preserving
    // newer sessions >= `event.securityVersion`).
    if (
      event.type === 'user.sessions_revoked' ||
      event.type === 'user.frozen' ||
      event.type === 'user.deletion_requested' ||
      event.type === 'user.deleted'
    ) {
      const staleEventVersion = Math.max(0, Math.trunc(event.securityVersion))
      const staleEventIatMs = Math.max(0, Math.trunc(event.iat * 1000))
      const staleStatements: D1Statement[] = []
      if (staleEventVersion > 0) {
        staleStatements.push(
          prepareIdentraSubjectVersionFence(
            db,
            issuer,
            event.sub,
            staleEventVersion,
            now,
          ),
        )
      } else {
        staleStatements.push(
          prepareIdentraSubjectCutoffFence(
            db,
            issuer,
            event.sub,
            staleEventIatMs,
            now,
          ),
        )
      }
      appendVersionedInvalidatePendingOnboardingStatements(
        db,
        staleStatements,
        issuer,
        event.sub,
        now,
        staleEventVersion,
      )
      appendVersionedRevokeBySubjectStatements(
        db,
        staleStatements,
        issuer,
        event.sub,
        staleEventVersion,
      )
      appendVersionedRevokeByLinkUserStatements(
        db,
        staleStatements,
        issuer,
        event.sub,
        staleEventVersion,
        link?.userId,
      )
      staleStatements.push(
        db
          .prepare(
            'INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at) VALUES(?,?,?,?)',
          )
          .bind(eventId, event.type, issuer, now),
      )
      try {
        await db.batch(staleStatements)
      } catch (error) {
        try {
          if (await hasIdentraProcessedEvent(db, eventId)) {
            return {
              ok: true,
              deduplicated: true,
              eventType: event.type,
            }
          }
        } catch {
          // Fall through to rethrow the original batch failure for 503 retry.
        }
        throw error
      }
      return {
        ok: true,
        ignoredStale: true,
        eventType: event.type,
      }
    }

    const { inserted } = await recordIdentraProcessedEvent(db, {
      eventId,
      eventType: event.type,
      issuer,
      processedAt: now,
    })
    if (!inserted) {
      return {
        ok: true,
        deduplicated: true,
        eventType: event.type,
      }
    }
    return {
      ok: true,
      ignoredStale: true,
      eventType: event.type,
    }
  }

  const nextSecurityVersion = Math.max(
    0,
    Math.trunc(decision.nextSecurityVersion),
  )
  const statements: D1Statement[] = []

  // Order within the atomic D1 transaction:
  // 1. Link status/securityVersion update & revocation fence FIRST (so concurrent
  //    mintIdentraPlatformSession sees the frozen/revoked link or revocation fence
  //    after session insert, or has its session revoked below),
  // 2. Pending onboarding invalidation (including events received before a link exists),
  // 3. Session revocations,
  // 4. Processed-event completion marker LAST (so any error rolls back the entire batch
  //    and leaves the event retryable on redelivery).
  const eventIatMs = Math.max(0, Math.trunc(event.iat * 1000))
  switch (event.type) {
    case 'session.revoked': {
      if (event.sid) {
        statements.push(
          prepareIdentraSidRevocationFence(db, issuer, event.sid, now),
        )
      } else {
        statements.push(
          prepareIdentraSubjectCutoffFence(
            db,
            issuer,
            event.sub,
            eventIatMs,
            now,
          ),
        )
      }
      appendInvalidatePendingOnboardingStatements(
        db,
        statements,
        issuer,
        event.sub,
        now,
        event.sid ?? null,
      )
      if (event.sid) {
        appendRevokeBySidStatements(
          db,
          statements,
          issuer,
          event.sid,
          event.sub,
        )
      } else {
        appendRevokeBySubjectStatements(db, statements, issuer, event.sub)
      }
      break
    }
    case 'grant.revoked': {
      // Persist grant-revocation fence atomically even when no link row exists yet,
      // so concurrent pre-revocation callbacks cannot create a surviving binding/session.
      // Keep identra_identity_links.status intact (only permanent account deletion marks
      // a link `revoked`) so fresh post-revocation re-consent can sign in cleanly.
      statements.push(
        prepareIdentraGrantRevocationFence(db, issuer, event.sub, now),
        db
          .prepare(
            `UPDATE identra_identity_links
             SET last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      appendInvalidatePendingOnboardingStatements(
        db,
        statements,
        issuer,
        event.sub,
        now,
      )
      appendRevokeBySubjectStatements(db, statements, issuer, event.sub)
      appendVersionedRevokeByLinkUserStatements(
        db,
        statements,
        issuer,
        event.sub,
        0,
        link?.userId,
      )
      break
    }
    case 'user.sessions_revoked': {
      statements.push(
        db
          .prepare(
            `UPDATE identra_identity_links
             SET last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      if (nextSecurityVersion > 0) {
        statements.push(
          prepareIdentraSubjectVersionFence(
            db,
            issuer,
            event.sub,
            nextSecurityVersion,
            now,
          ),
        )
      } else {
        statements.push(
          prepareIdentraSubjectCutoffFence(
            db,
            issuer,
            event.sub,
            eventIatMs,
            now,
          ),
        )
      }
      appendVersionedInvalidatePendingOnboardingStatements(
        db,
        statements,
        issuer,
        event.sub,
        now,
        nextSecurityVersion,
      )
      appendVersionedRevokeBySubjectStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
      )
      appendVersionedRevokeByLinkUserStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
        link?.userId,
      )
      break
    }
    case 'user.frozen': {
      statements.push(
        db
          .prepare(
            `UPDATE identra_identity_links
             SET status='frozen',
                 last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      if (nextSecurityVersion > 0) {
        statements.push(
          prepareIdentraSubjectVersionFence(
            db,
            issuer,
            event.sub,
            nextSecurityVersion,
            now,
          ),
        )
      }
      appendVersionedInvalidatePendingOnboardingStatements(
        db,
        statements,
        issuer,
        event.sub,
        now,
        nextSecurityVersion,
      )
      appendVersionedRevokeBySubjectStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
      )
      appendVersionedRevokeByLinkUserStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
        link?.userId,
      )
      break
    }
    case 'user.unfrozen': {
      // Decide transition from stored row state inside the transaction so concurrent
      // freezes/profile updates never leave a frozen account stuck or unrevoke a revoked link.
      statements.push(
        db
          .prepare(
            `UPDATE identra_identity_links
             SET status=CASE WHEN status='frozen' THEN 'active' ELSE status END,
                 last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      break
    }
    case 'user.deletion_requested': {
      statements.push(
        db
          .prepare(
            `UPDATE identra_identity_links
             SET status='frozen',
                 last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      if (nextSecurityVersion > 0) {
        statements.push(
          prepareIdentraSubjectVersionFence(
            db,
            issuer,
            event.sub,
            nextSecurityVersion,
            now,
          ),
        )
      }
      appendVersionedInvalidatePendingOnboardingStatements(
        db,
        statements,
        issuer,
        event.sub,
        now,
        nextSecurityVersion,
      )
      appendVersionedRevokeBySubjectStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
      )
      appendVersionedRevokeByLinkUserStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
        link?.userId,
      )
      break
    }
    case 'user.deleted': {
      statements.push(
        db
          .prepare(
            `UPDATE identra_identity_links
             SET status='revoked',
                 last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      if (nextSecurityVersion > 0) {
        statements.push(
          prepareIdentraSubjectVersionFence(
            db,
            issuer,
            event.sub,
            nextSecurityVersion,
            now,
          ),
        )
      }
      appendVersionedInvalidatePendingOnboardingStatements(
        db,
        statements,
        issuer,
        event.sub,
        now,
        nextSecurityVersion,
      )
      appendVersionedRevokeBySubjectStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
      )
      appendVersionedRevokeByLinkUserStatements(
        db,
        statements,
        issuer,
        event.sub,
        nextSecurityVersion,
        link?.userId,
      )
      break
    }
    case 'user.email_changed': {
      const nextEmail =
        typeof event.data?.email === 'string' && event.data.email.trim()
          ? event.data.email.trim().toLowerCase()
          : undefined
      const nextEmailVerified =
        typeof event.data?.emailVerified === 'boolean'
          ? event.data.emailVerified
          : undefined
      statements.push(
        db
          .prepare(
            `UPDATE identra_identity_links
             SET external_email=CASE WHEN ?=1 THEN ? ELSE external_email END,
                 external_email_verified=CASE WHEN ?=1 THEN ? ELSE external_email_verified END,
                 last_security_version=MAX(last_security_version,?),
                 updated_at=?
             WHERE issuer=? AND subject=? AND last_security_version<?`,
          )
          .bind(
            nextEmail !== undefined ? 1 : 0,
            nextEmail ?? null,
            nextEmailVerified !== undefined ? 1 : 0,
            nextEmailVerified ? 1 : 0,
            nextSecurityVersion,
            now,
            issuer,
            event.sub,
            nextSecurityVersion,
          ),
      )
      break
    }
  }

  statements.push(
    db
      .prepare(
        'INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at) VALUES(?,?,?,?)',
      )
      .bind(eventId, event.type, issuer, now),
  )

  try {
    await db.batch(statements)
  } catch (error) {
    try {
      if (await hasIdentraProcessedEvent(db, eventId)) {
        return {
          ok: true,
          deduplicated: true,
          eventType: event.type,
        }
      }
    } catch {
      // Fall through to rethrow the original batch failure for 503 retry.
    }
    throw error
  }

  return { ok: true, eventType: event.type }
}
