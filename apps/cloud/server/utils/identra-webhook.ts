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
import type { PlatformD1 } from '@chronoframe/platform'
import {
  getIdentraIdentityLinkBySubject,
  recordIdentraProcessedEvent,
  revokeIdentraSessionsBySid,
  revokeIdentraSessionsBySubject,
  revokeIdentraSessionsByUserId,
  updateIdentraIdentityLinkProfile,
  updateIdentraIdentityLinkStatus,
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
  if (verified.kind === 'webhook_test') {
    const { inserted } = await recordIdentraProcessedEvent(db, {
      eventId: `wh:${verified.jti}`,
      eventType: 'webhook.test',
      issuer,
      processedAt: nowIso,
    })
    return {
      ok: true,
      ...(inserted ? {} : { deduplicated: true }),
      eventType: 'webhook.test',
    }
  }

  const event = verified.event
  const { inserted } = await recordIdentraProcessedEvent(db, {
    eventId: `wh:${event.jti}`,
    eventType: event.type,
    issuer,
    processedAt: nowIso,
  })
  if (!inserted) {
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
    return {
      ok: true,
      ignoredStale: true,
      eventType: event.type,
    }
  }

  switch (event.type) {
    case 'session.revoked': {
      if (event.sid) {
        await revokeIdentraSessionsBySid(db, issuer, event.sid, event.sub)
      } else {
        await revokeIdentraSessionsBySubject(db, issuer, event.sub)
      }
      break
    }
    case 'grant.revoked': {
      await revokeIdentraSessionsBySubject(db, issuer, event.sub)
      if (link) {
        await updateIdentraIdentityLinkStatus(db, {
          issuer,
          subject: event.sub,
          status: 'revoked',
          securityVersion: decision.nextSecurityVersion,
          nowIso,
        })
      }
      break
    }
    case 'user.sessions_revoked': {
      await revokeIdentraSessionsBySubject(db, issuer, event.sub)
      if (link) {
        await revokeIdentraSessionsByUserId(db, link.userId)
        await updateIdentraIdentityLinkProfile(db, {
          issuer,
          subject: event.sub,
          lastSecurityVersion: decision.nextSecurityVersion,
          nowIso,
        })
      }
      break
    }
    case 'user.frozen': {
      await revokeIdentraSessionsBySubject(db, issuer, event.sub)
      if (link) {
        await revokeIdentraSessionsByUserId(db, link.userId)
        await updateIdentraIdentityLinkStatus(db, {
          issuer,
          subject: event.sub,
          status: 'frozen',
          securityVersion: decision.nextSecurityVersion,
          nowIso,
        })
      }
      break
    }
    case 'user.unfrozen': {
      if (link) {
        if (link.status === 'frozen') {
          await updateIdentraIdentityLinkStatus(db, {
            issuer,
            subject: event.sub,
            status: 'active',
            securityVersion: decision.nextSecurityVersion,
            nowIso,
          })
        } else {
          await updateIdentraIdentityLinkProfile(db, {
            issuer,
            subject: event.sub,
            lastSecurityVersion: decision.nextSecurityVersion,
            nowIso,
          })
        }
      }
      break
    }
    case 'user.deletion_requested': {
      await revokeIdentraSessionsBySubject(db, issuer, event.sub)
      if (link) {
        await revokeIdentraSessionsByUserId(db, link.userId)
        await updateIdentraIdentityLinkStatus(db, {
          issuer,
          subject: event.sub,
          status: 'frozen',
          securityVersion: decision.nextSecurityVersion,
          nowIso,
        })
      }
      break
    }
    case 'user.deleted': {
      await revokeIdentraSessionsBySubject(db, issuer, event.sub)
      if (link) {
        await revokeIdentraSessionsByUserId(db, link.userId)
        await updateIdentraIdentityLinkStatus(db, {
          issuer,
          subject: event.sub,
          status: 'revoked',
          securityVersion: decision.nextSecurityVersion,
          nowIso,
        })
      }
      break
    }
    case 'user.email_changed': {
      if (link) {
        const nextEmail =
          typeof event.data?.email === 'string' && event.data.email.trim()
            ? event.data.email.trim().toLowerCase()
            : undefined
        const nextEmailVerified =
          typeof event.data?.emailVerified === 'boolean'
            ? event.data.emailVerified
            : undefined
        await updateIdentraIdentityLinkProfile(db, {
          issuer,
          subject: event.sub,
          ...(nextEmail !== undefined ? { externalEmail: nextEmail } : {}),
          ...(nextEmailVerified !== undefined
            ? { externalEmailVerified: nextEmailVerified }
            : {}),
          lastSecurityVersion: decision.nextSecurityVersion,
          nowIso,
        })
      }
      break
    }
  }

  return { ok: true, eventType: event.type }
}
