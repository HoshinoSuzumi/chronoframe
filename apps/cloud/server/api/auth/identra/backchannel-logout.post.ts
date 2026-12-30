import {
  identraSsoRuntimeConfig,
  recordIdentraProcessedEvent,
  revokeIdentraSessionsBySid,
  revokeIdentraSessionsBySubject,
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
  // OIDC Back-Channel Logout 1.0 §2.8: emit no-store + no-cache BEFORE any parsing/verification (both 200 and 400).
  setResponseHeader(event, 'Cache-Control', 'no-store')
  setResponseHeader(event, 'Pragma', 'no-cache')

  try {
    const config = useRuntimeConfig(event).platform
    const db = platformDatabase(event)
    const cfEnv = event.context.cloudflare?.env as
      | Record<string, unknown>
      | undefined
    const runtime = await identraSsoRuntimeConfig(
      db,
      resolveIdentraEncryptionSecret(config, cfEnv),
    )
    if (!runtime.isRuntimeConfigured) {
      setResponseStatus(event, 400)
      return { ok: false, error: 'sso_disabled' }
    }

    const client = await getIdentraClient(runtime, {
      portalOrigin: config.portalOrigin,
      allowInsecureEnv: resolveIdentraAllowInsecure(config, cfEnv),
      cfEnv,
    })

    const boundedRequest = await readBoundedWebRequest(
      toWebRequest(event),
      MAX_BCL_BODY_BYTES,
    )
    const verified = await client.verifyBackchannelLogoutRequest(boundedRequest)

    const { inserted } = await recordIdentraProcessedEvent(db, {
      eventId: `bcl:${verified.jti}`,
      eventType: 'backchannel_logout',
      issuer: runtime.issuerUrl,
    })
    if (!inserted) {
      return { ok: true, deduplicated: true }
    }

    if (verified.sessionId) {
      await revokeIdentraSessionsBySid(
        db,
        runtime.issuerUrl,
        verified.sessionId,
        verified.subject ?? null,
      )
    } else if (verified.subject) {
      await revokeIdentraSessionsBySubject(
        db,
        runtime.issuerUrl,
        verified.subject,
      )
    }

    return { ok: true }
  } catch {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    setResponseHeader(event, 'Pragma', 'no-cache')
    setResponseStatus(event, 400)
    return { ok: false, error: 'invalid_logout_token' }
  }
})
