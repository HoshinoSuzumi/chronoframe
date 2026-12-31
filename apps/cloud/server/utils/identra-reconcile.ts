import { MAX_REVOCATION_CHECK_BATCH_SIZE } from '@uniiem/identra/constants'
import type { PlatformD1 } from '@chronoframe/platform'
import {
  getIdentraIdentityLinkBySubject,
  healGrantRevokedIdentraIdentityLink,
  identraSsoRuntimeConfig,
  invalidateIdentraPendingOnboardingBySubject,
  listActiveIdentraSessionsForReconciliation,
  listGrantRevokedIdentraLinksForReconciliation,
  listIdentraLinksForReconciliation,
  prepareIdentraGrantRevocationFence,
  prepareIdentraSidRevocationFence,
  prepareIdentraSubjectVersionFence,
  pruneIdentraTransientRows,
  reconcileActiveIdentraIdentityLink,
  revokeIdentraSessionsBySid,
  revokeIdentraSessionsBySubject,
  revokeIdentraSessionsByUserId,
  updateIdentraIdentityLinkStatus,
  type IdentraIdentityLinkRecord,
} from '@chronoframe/platform/identra-sso'
import { allRows } from '../../../../packages/platform/src/subscriptions.ts'
import { getIdentraClient, type IdentraFetchLike } from './identra.ts'

export interface ReconcileIdentraRevocationsOptions {
  encryptionSecret: string
  portalOrigin: string
  allowInsecureEnv?: string | boolean
  cfEnv?: Record<string, unknown>
  now?: Date | number
  fetch?: IdentraFetchLike
}

export interface ReconcileIdentraRevocationsResult {
  skipped: boolean
  checkedSubjects: number
  checkedSids: number
  frozenCount: number
  unfrozenCount: number
  healedCount: number
  revokedSessions: number
  pruned: {
    authTxDeleted: number
    pendingOnboardingDeleted: number
    processedEventsDeleted: number
  }
}

async function revokeIdentraSessionsCreatedBefore(
  db: PlatformD1,
  issuer: string,
  subject: string,
  cutoffIso: string,
): Promise<number> {
  const deleted = await allRows<{ id: number }>(
    db
      .prepare(
        `DELETE FROM platform_auth_sessions
         WHERE id IN (
           SELECT session_id FROM identra_session_meta
           WHERE issuer=? AND subject=? AND created_at<?
         )
         RETURNING id`,
      )
      .bind(issuer, subject, cutoffIso),
  )
  if (deleted.length > 0) {
    await db
      .prepare(
        'DELETE FROM identra_session_meta WHERE issuer=? AND subject=? AND created_at<? AND NOT EXISTS (SELECT 1 FROM platform_auth_sessions s WHERE s.id=identra_session_meta.session_id)',
      )
      .bind(issuer, subject, cutoffIso)
      .run()
  }
  return deleted.length
}

/**
 * Periodically reconciles Identra subject freeze/deletion/revokedBefore states
 * and active sessions via `POST /api/v1/revocation/check` (chunked by 200),
 * plus prunes expired transient rows and onboarding OTP verifications.
 */
export async function reconcileIdentraRevocations(
  db: PlatformD1,
  options: ReconcileIdentraRevocationsOptions,
): Promise<ReconcileIdentraRevocationsResult> {
  const nowMs =
    options.now instanceof Date
      ? options.now.getTime()
      : typeof options.now === 'number'
        ? options.now
        : Date.now()
  const nowIso = new Date(nowMs).toISOString()

  let pruned = {
    authTxDeleted: 0,
    pendingOnboardingDeleted: 0,
    processedEventsDeleted: 0,
  }
  try {
    pruned = await pruneIdentraTransientRows(db, nowIso)
    await db
      .prepare(
        "DELETE FROM platform_verifications WHERE (identifier LIKE 'identra-claim-email:%' OR identifier LIKE 'identra-claim-2fa:%') AND expires_at<=?",
      )
      .bind(nowMs)
      .run()
  } catch {
    // Table may not exist yet before migration 0052 is applied.
  }

  const runtime = await identraSsoRuntimeConfig(db, options.encryptionSecret)
  if (!runtime.isRuntimeConfigured) {
    return {
      skipped: true,
      checkedSubjects: 0,
      checkedSids: 0,
      frozenCount: 0,
      unfrozenCount: 0,
      healedCount: 0,
      revokedSessions: 0,
      pruned,
    }
  }

  const [links, grantRevokedLinks, activeSessions] = await Promise.all([
    listIdentraLinksForReconciliation(db, runtime.issuerUrl),
    listGrantRevokedIdentraLinksForReconciliation(db, runtime.issuerUrl),
    listActiveIdentraSessionsForReconciliation(db, runtime.issuerUrl, nowMs),
  ])

  const linkBySubject = new Map<string, IdentraIdentityLinkRecord>()
  const grantRevokedSubjects = new Set<string>()
  const subjectSet = new Set<string>()
  for (const link of links) {
    linkBySubject.set(link.subject, link)
    subjectSet.add(link.subject)
  }
  for (const link of grantRevokedLinks) {
    linkBySubject.set(link.subject, link)
    grantRevokedSubjects.add(link.subject)
    subjectSet.add(link.subject)
  }
  const sidSet = new Set<string>()
  for (const session of activeSessions) {
    subjectSet.add(session.subject)
    if (session.identraSid) {
      sidSet.add(session.identraSid)
    }
  }

  const subjects = [...subjectSet]
  const sids = [...sidSet]
  if (subjects.length === 0 && sids.length === 0) {
    return {
      skipped: false,
      checkedSubjects: 0,
      checkedSids: 0,
      frozenCount: 0,
      unfrozenCount: 0,
      healedCount: 0,
      revokedSessions: 0,
      pruned,
    }
  }

  const client = await getIdentraClient(runtime, {
    portalOrigin: options.portalOrigin,
    allowInsecureEnv: options.allowInsecureEnv,
    cfEnv: options.cfEnv,
    ...(options.fetch ? { fetchOverride: options.fetch } : {}),
  })

  let frozenCount = 0
  let unfrozenCount = 0
  let healedCount = 0
  let revokedSessions = 0

  const totalBatches = Math.max(
    Math.ceil(subjects.length / MAX_REVOCATION_CHECK_BATCH_SIZE),
    Math.ceil(sids.length / MAX_REVOCATION_CHECK_BATCH_SIZE),
  )

  for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
    const start = batchIdx * MAX_REVOCATION_CHECK_BATCH_SIZE
    const end = start + MAX_REVOCATION_CHECK_BATCH_SIZE
    const batchSubjects = subjects.slice(start, end)
    const batchSids = sids.slice(start, end)

    const sinceSecurityVersion: Record<string, number> = {}
    for (const sub of batchSubjects) {
      // Always request full live state for `grantRevokedSubjects` regardless of stored version.
      if (grantRevokedSubjects.has(sub)) continue
      const link = linkBySubject.get(sub)
      if (link) {
        sinceSecurityVersion[sub] = link.lastSecurityVersion
      }
    }

    const response = await client.checkRevocation({
      ...(batchSubjects.length > 0 ? { subjects: batchSubjects } : {}),
      ...(batchSids.length > 0 ? { sids: batchSids } : {}),
      ...(Object.keys(sinceSecurityVersion).length > 0
        ? { sinceSecurityVersion }
        : {}),
    })

    for (const state of response.subjects) {
      const link = linkBySubject.get(state.sub)
      const isGrantRevokedCandidate =
        link !== undefined && grantRevokedSubjects.has(state.sub)
      if (link && state.securityVersion < link.lastSecurityVersion) {
        continue
      }
      if (state.deletionRequested || state.frozen) {
        let shouldCleanup = true
        if (link) {
          if (isGrantRevokedCandidate) {
            if (state.deletionRequested) {
              // Keep `revoked` links strictly `revoked`, but if a concurrent callback
              // already healed the link to `active` at <= `state.securityVersion`,
              // freeze it immediately so the subject cannot remain active.
              const frozeActive = await updateIdentraIdentityLinkStatus(db, {
                issuer: runtime.issuerUrl,
                subject: state.sub,
                status: 'frozen',
                securityVersion: state.securityVersion,
                expectedStatus: 'active',
                maxCurrentSecurityVersion: state.securityVersion,
                nowIso,
              })
              if (frozeActive) {
                frozenCount += 1
              } else {
                const latestLink = await getIdentraIdentityLinkBySubject(
                  db,
                  runtime.issuerUrl,
                  state.sub,
                )
                if (
                  latestLink &&
                  latestLink.lastSecurityVersion > state.securityVersion
                ) {
                  shouldCleanup = false
                }
              }
            } else {
              // Subject is frozen (not pending deletion): transition legacy
              // grant-revoked link to `frozen` so future `user.unfrozen` can lift it.
              const applied = await healGrantRevokedIdentraIdentityLink(db, {
                issuer: runtime.issuerUrl,
                subject: state.sub,
                status: 'frozen',
                securityVersion: state.securityVersion,
                expectedSecurityVersion: link.lastSecurityVersion,
                nowIso,
              })
              if (applied) {
                frozenCount += 1
              } else {
                const latestLink = await getIdentraIdentityLinkBySubject(
                  db,
                  runtime.issuerUrl,
                  state.sub,
                )
                if (
                  latestLink &&
                  latestLink.lastSecurityVersion > state.securityVersion
                ) {
                  shouldCleanup = false
                } else if (latestLink?.status === 'active') {
                  // A concurrent callback healed `revoked` -> `active` after our snapshot;
                  // freeze the active link now and still run fence + session revocation below.
                  const frozeActive = await updateIdentraIdentityLinkStatus(
                    db,
                    {
                      issuer: runtime.issuerUrl,
                      subject: state.sub,
                      status: 'frozen',
                      securityVersion: state.securityVersion,
                      expectedStatus: 'active',
                      maxCurrentSecurityVersion: state.securityVersion,
                      nowIso,
                    },
                  )
                  if (frozeActive) {
                    frozenCount += 1
                  } else {
                    const afterRetry = await getIdentraIdentityLinkBySubject(
                      db,
                      runtime.issuerUrl,
                      state.sub,
                    )
                    if (
                      afterRetry &&
                      afterRetry.lastSecurityVersion > state.securityVersion
                    ) {
                      shouldCleanup = false
                    }
                  }
                } else if (
                  latestLink?.status === 'frozen' &&
                  latestLink.lastSecurityVersion < state.securityVersion
                ) {
                  const refroze = await updateIdentraIdentityLinkStatus(db, {
                    issuer: runtime.issuerUrl,
                    subject: state.sub,
                    status: 'frozen',
                    securityVersion: state.securityVersion,
                    expectedStatus: 'frozen',
                    maxCurrentSecurityVersion: state.securityVersion,
                    nowIso,
                  })
                  if (!refroze) {
                    const afterRetry = await getIdentraIdentityLinkBySubject(
                      db,
                      runtime.issuerUrl,
                      state.sub,
                    )
                    if (
                      afterRetry &&
                      afterRetry.lastSecurityVersion > state.securityVersion
                    ) {
                      shouldCleanup = false
                    }
                  }
                }
              }
            }
          } else {
            const applied = await updateIdentraIdentityLinkStatus(db, {
              issuer: runtime.issuerUrl,
              subject: state.sub,
              status: 'frozen',
              securityVersion: state.securityVersion,
              maxCurrentSecurityVersion: state.securityVersion,
              nowIso,
            })
            if (!applied) {
              shouldCleanup = false
            } else if (link.status !== 'frozen') {
              frozenCount += 1
            }
          }
        }
        if (!shouldCleanup) {
          continue
        }
        if (state.securityVersion > 0) {
          await prepareIdentraSubjectVersionFence(
            db,
            runtime.issuerUrl,
            state.sub,
            state.securityVersion,
            nowIso,
          ).run()
        }
        await invalidateIdentraPendingOnboardingBySubject(
          db,
          runtime.issuerUrl,
          state.sub,
          { nowIso },
        )
        revokedSessions += await revokeIdentraSessionsBySubject(
          db,
          runtime.issuerUrl,
          state.sub,
        )
        if (link) {
          revokedSessions += await revokeIdentraSessionsByUserId(
            db,
            link.userId,
          )
        }
        continue
      }

      const cutoffMs = state.revokedBefore
        ? Date.parse(state.revokedBefore)
        : Number.NaN
      const cutoffIso = Number.isFinite(cutoffMs)
        ? new Date(cutoffMs).toISOString()
        : null

      if (cutoffIso) {
        // Persist grant-style initiation fence BEFORE activating/unfreezing the link
        // so no callback initiated at or before `revokedBefore` can slip through the
        // window between link activation and fence write, while fresh post-revocation
        // re-consent reusing an active Identra session (`auth_time < revokedBefore`)
        // still succeeds.
        await prepareIdentraGrantRevocationFence(
          db,
          runtime.issuerUrl,
          state.sub,
          cutoffIso,
        ).run()
        if (link && state.securityVersion > link.lastSecurityVersion) {
          await prepareIdentraSubjectVersionFence(
            db,
            runtime.issuerUrl,
            state.sub,
            state.securityVersion,
            nowIso,
          ).run()
        }
      }

      if (isGrantRevokedCandidate) {
        const healed = await healGrantRevokedIdentraIdentityLink(db, {
          issuer: runtime.issuerUrl,
          subject: state.sub,
          status: 'active',
          securityVersion: state.securityVersion,
          expectedSecurityVersion: link.lastSecurityVersion,
          nowIso,
        })
        if (healed) {
          healedCount += 1
        }
      } else if (link && state.securityVersion > link.lastSecurityVersion) {
        const reconciled = await reconcileActiveIdentraIdentityLink(db, {
          issuer: runtime.issuerUrl,
          subject: state.sub,
          securityVersion: state.securityVersion,
          nowIso,
        })
        if (reconciled.unfrozen) {
          unfrozenCount += 1
        }
      }

      if (cutoffIso) {
        await invalidateIdentraPendingOnboardingBySubject(
          db,
          runtime.issuerUrl,
          state.sub,
          { createdBeforeIso: cutoffIso, nowIso },
        )
        revokedSessions += await revokeIdentraSessionsCreatedBefore(
          db,
          runtime.issuerUrl,
          state.sub,
          cutoffIso,
        )
      }
    }

    for (const sess of response.sessions) {
      if (sess.active === false) {
        await prepareIdentraSidRevocationFence(
          db,
          runtime.issuerUrl,
          sess.sid,
          nowIso,
        ).run()
        revokedSessions += await revokeIdentraSessionsBySid(
          db,
          runtime.issuerUrl,
          sess.sid,
        )
      }
    }
  }

  return {
    skipped: false,
    checkedSubjects: subjects.length,
    checkedSids: sids.length,
    frozenCount,
    unfrozenCount,
    healedCount,
    revokedSessions,
    pruned,
  }
}
