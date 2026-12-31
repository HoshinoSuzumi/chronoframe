import type { PlatformD1 } from '@chronoframe/platform'
import {
  resolveIdentraAllowInsecure,
  resolveIdentraEncryptionSecret,
} from '../utils/identra.ts'
import { reconcileIdentraRevocations } from '../utils/identra-reconcile.ts'

export {
  reconcileIdentraRevocations,
  type ReconcileIdentraRevocationsOptions,
  type ReconcileIdentraRevocationsResult,
} from '../utils/identra-reconcile.ts'

const registerNitroPlugin =
  typeof defineNitroPlugin === 'function'
    ? defineNitroPlugin
    : <T>(plugin: T): T => plugin

export default registerNitroPlugin((app) => {
  app.hooks.hook('cloudflare:scheduled', async ({ env }) => {
    const cfEnv = (env ?? {}) as Record<string, unknown>
    const db = cfEnv.DB as PlatformD1 | undefined
    if (!db) return
    const encryptionSecret = resolveIdentraEncryptionSecret(
      {
        identraEncryptionKey: '',
        storageSecret: '',
      },
      cfEnv,
    )
    const portalOrigin = String(
      cfEnv.NUXT_PLATFORM_PORTAL_ORIGIN || 'https://app.chronoframe.art',
    )
    const allowInsecureEnv = resolveIdentraAllowInsecure(
      { identraAllowInsecureHttp: '' },
      cfEnv,
    )
    await reconcileIdentraRevocations(db, {
      encryptionSecret,
      portalOrigin,
      allowInsecureEnv,
      cfEnv,
    }).catch(() => console.error('identra_reconciliation_failed'))
  })
})
