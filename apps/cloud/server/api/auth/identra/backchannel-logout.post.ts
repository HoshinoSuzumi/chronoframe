import type { D1Statement } from '@chronoframe/platform'
import {
  hasIdentraProcessedEvent,
  identraSsoRuntimeConfig,
  prepareIdentraSidRevocationFence,
  prepareIdentraSubjectCutoffFence,
} from '@chronoframe/platform/identra-sso'
import {
  defineEventHandler,
  setResponseHeader,
  setResponseStatus,
  toWebRequest,
} from 'h3'
import { platformDatabase } from '../../../../../shared/platform/runtime'
import {
  getIdentraClient,
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
} from '../../../utils/identra'

const MAX_BCL_BODY_BYTES = 64 * 1024

async function readBoundedWebRequest(
  request: Request,
  limit: number,
): Promise<Request> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error('Backchannel logout body too large')
  }
  if (!request.body) {
    throw new Error('Missing backchannel logout body')
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Backchannel logout body too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: merged,
  })
}

export default defineEventHandler(async (event) => {
  // OIDC Back-Channel Logout 1.0 §2.8: emit no-store + no-cache BEFORE any parsing/verification (both 200 and 400/503).
  setResponseHeader(event, 'Cache-Control', 'no-store')
  setResponseHeader(event, 'Pragma', 'no-cache')

  let db: ReturnType<typeof platformDatabase>
  let runtime: Awaited<ReturnType<typeof identraSsoRuntimeConfig>>
  const config = useRuntimeConfig(event).platform
  const cfEnv = event.context.cloudflare?.env as
    | Record<string, unknown>
    | undefined

  try {
    db = platformDatabase(event)
    runtime = await identraSsoRuntimeConfig(
      db,
      resolveIdentraEncryptionSecret(config, cfEnv),
    )
  } catch {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    setResponseHeader(event, 'Pragma', 'no-cache')
    setResponseStatus(event, 503)
    return { ok: false, error: 'service_unavailable' }
  }

  if (!runtime.isRuntimeConfigured) {
    setResponseStatus(event, 400)
    return { ok: false, error: 'sso_disabled' }
  }

  let verified: Awaited<
    ReturnType<
      Awaited<
        ReturnType<typeof getIdentraClient>
      >['verifyBackchannelLogoutRequest']
    >
  >
  try {
    const client = await getIdentraClient(runtime, {
      portalOrigin: config.portalOrigin,
      allowInsecureEnv: resolveIdentraAllowInsecure(config, cfEnv),
      cfEnv,
    })
    const boundedRequest = await readBoundedWebRequest(
      toWebRequest(event),
      MAX_BCL_BODY_BYTES,
    )
    verified = await client.verifyBackchannelLogoutRequest(boundedRequest)
  } catch {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    setResponseHeader(event, 'Pragma', 'no-cache')
    setResponseStatus(event, 400)
    return { ok: false, error: 'invalid_logout_token' }
  }

  const eventId = `bcl:${verified.jti}`
  try {
    if (await hasIdentraProcessedEvent(db, eventId)) {
      return { ok: true, deduplicated: true }
    }

    const nowIso = new Date().toISOString()
    const statements: D1Statement[] = []
    if (verified.sessionId) {
      // Persist SID revocation fence BEFORE deleting sessions so any concurrent
      // mintIdentraPlatformSession sees the fence post-insert or is deleted below.
      statements.push(
        prepareIdentraSidRevocationFence(
          db,
          runtime.issuerUrl,
          verified.sessionId,
          nowIso,
        ),
      )
      if (verified.subject) {
        statements.push(
          db
            .prepare(
              'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND subject=?)',
            )
            .bind(runtime.issuerUrl, verified.sessionId, verified.subject),
          db
            .prepare(
              'DELETE FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
            )
            .bind(runtime.issuerUrl, verified.sessionId, verified.subject),
        )
      } else {
        statements.push(
          db
            .prepare(
              'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND identra_sid=?)',
            )
            .bind(runtime.issuerUrl, verified.sessionId),
          db
            .prepare(
              'DELETE FROM identra_session_meta WHERE issuer=? AND identra_sid=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
            )
            .bind(runtime.issuerUrl, verified.sessionId),
        )
      }
    } else if (verified.subject) {
      // Persist subject-wide logout fence BEFORE deleting sessions so any in-flight
      // login predating this logout cannot mint a surviving session.
      statements.push(
        prepareIdentraSubjectCutoffFence(
          db,
          runtime.issuerUrl,
          verified.subject,
          Math.max(0, Math.trunc(verified.issuedAt * 1000)),
          nowIso,
        ),
      )
      statements.push(
        db
          .prepare(
            'DELETE FROM platform_auth_sessions WHERE id IN (SELECT session_id FROM identra_session_meta WHERE issuer=? AND subject=?)',
          )
          .bind(runtime.issuerUrl, verified.subject),
        db
          .prepare(
            'DELETE FROM identra_session_meta WHERE issuer=? AND subject=? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
          )
          .bind(runtime.issuerUrl, verified.subject),
      )
    }

    // Commit session revocation and processed-event marker atomically so failed
    // revocations never leave a completion marker that suppresses redelivery.
    statements.push(
      db
        .prepare(
          'INSERT INTO identra_processed_events(event_id,event_type,issuer,processed_at) VALUES(?,?,?,?)',
        )
        .bind(eventId, 'backchannel_logout', runtime.issuerUrl, nowIso),
    )

    try {
      await db.batch(statements)
    } catch (error) {
      try {
        if (await hasIdentraProcessedEvent(db, eventId)) {
          return { ok: true, deduplicated: true }
        }
      } catch {
        // Fall through to 503 retry response.
      }
      throw error
    }

    return { ok: true }
  } catch {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    setResponseHeader(event, 'Pragma', 'no-cache')
    setResponseStatus(event, 503)
    return { ok: false, error: 'service_unavailable' }
  }
})
