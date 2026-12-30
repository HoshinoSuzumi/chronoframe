import { identraSsoRuntimeConfig } from '@chronoframe/platform/identra-sso'
import {
  defineEventHandler,
  setResponseHeader,
  setResponseStatus,
  toWebRequest,
} from 'h3'
import { platformDatabase } from '../../../../../shared/platform/runtime'
import { resolveIdentraEncryptionSecret } from '../../../utils/identra'
import {
  IdentraWebhookHttpError,
  applyIdentraWebhookResult,
  verifyIdentraWebhookWithTestFallback,
} from '../../../utils/identra-webhook'

const MAX_WEBHOOK_BYTES = 256 * 1024

async function readBoundedRequestBytes(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new IdentraWebhookHttpError(
      413,
      'payload_too_large',
      'Webhook payload too large',
    )
  }
  if (!request.body) {
    throw new IdentraWebhookHttpError(
      400,
      'missing_raw_body',
      'Missing webhook body',
    )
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
        throw new IdentraWebhookHttpError(
          413,
          'payload_too_large',
          'Webhook payload too large',
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) {
    throw new IdentraWebhookHttpError(
      400,
      'missing_raw_body',
      'Empty webhook body',
    )
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')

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
    if (!runtime.isRuntimeConfigured || runtime.webhookSecrets.length === 0) {
      setResponseStatus(event, 401)
      return { ok: false, error: 'webhook_not_configured' }
    }

    const webRequest = toWebRequest(event)
    const rawBytes = await readBoundedRequestBytes(
      webRequest,
      MAX_WEBHOOK_BYTES,
    )

    const verified = await verifyIdentraWebhookWithTestFallback({
      rawBytes,
      requestUrl: webRequest.url,
      headers: webRequest.headers,
      webhookSecrets: runtime.webhookSecrets,
      expectedIssuer: runtime.issuerUrl,
      clientId: runtime.clientId,
    })

    return await applyIdentraWebhookResult(db, runtime.issuerUrl, verified)
  } catch (error) {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    if (error instanceof IdentraWebhookHttpError) {
      setResponseStatus(event, error.statusCode)
      return { ok: false, error: error.code }
    }
    setResponseStatus(event, 503)
    return { ok: false, error: 'service_unavailable' }
  }
})
