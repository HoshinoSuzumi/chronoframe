import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../packages/database/src/schema.ts'

const localConfig = JSON.stringify({
  provider: 'local',
  basePath: './data/storage',
})
const s3RelativeCdnConfig = JSON.stringify({
  provider: 's3',
  bucket: 'photos',
  region: 'auto',
  endpoint: 'https://s3.example.com',
  cdnUrl: '/storage',
  accessKeyId: 'id',
  secretAccessKey: 'secret',
})
const s3WildcardCdnConfig = JSON.stringify({
  provider: 's3',
  bucket: 'photos',
  region: 'auto',
  endpoint: 'https://s3.example.com',
  cdnUrl: '/stor_ge',
  accessKeyId: 'id',
  secretAccessKey: 'secret',
})
const s3ShortPrefixCdnConfig = JSON.stringify({
  provider: 's3',
  bucket: 'photos',
  region: 'auto',
  endpoint: 'https://s3.example.com',
  cdnUrl: '/stor',
  accessKeyId: 'id',
  secretAccessKey: 'secret',
})
const s3PlainConfig = JSON.stringify({
  provider: 's3',
  bucket: 'photos',
  region: 'auto',
  endpoint: 'https://s3.example.com',
  accessKeyId: 'id',
  secretAccessKey: 'secret',
})
const openListConfig = JSON.stringify({
  provider: 'openlist',
  baseUrl: 'https://olist.example.com',
  rootPath: '/115/photos',
  token: 'fixture',
  cdnUrl: '',
})

test('migration 0022 rebinds provably wrong bindings, keeps valid snapshots and refreshes pending jobs', () => {
  const sqlite = new Database(':memory:')
  try {
    const db = drizzle(sqlite, { schema })
    migrate(db, { migrationsFolder: './packages/database/migrations' })

    let site = sqlite
      .prepare('SELECT id FROM sites ORDER BY id LIMIT 1')
      .get() as { id: number } | undefined
    if (!site) {
      sqlite.prepare('INSERT INTO workspaces (name) VALUES (?)').run('default')
      sqlite
        .prepare('INSERT INTO sites (workspace_id, name) VALUES (1, ?)')
        .run('Default')
      site = sqlite
        .prepare('SELECT id FROM sites ORDER BY id LIMIT 1')
        .get() as {
        id: number
      }
    }
    const sid = site.id
    const insertProvider = sqlite.prepare(
      'INSERT INTO settings_storage_providers (id, name, provider, config, site_id, revision) VALUES (?, ?, ?, ?, ?, 1)',
    )
    const repurpose = sqlite.prepare(
      'UPDATE settings_storage_providers SET provider = ?, config = ? WHERE id = ?',
    )
    // Connection 1: S3 at revision 1, repurposed to local in place.
    insertProvider.run(1, 'Former S3', 's3', s3RelativeCdnConfig, sid)
    repurpose.run('local', localConfig, 1)
    insertProvider.run(2, 'S3 relative CDN', 's3', s3RelativeCdnConfig, sid)
    insertProvider.run(3, 'S3 wildcard CDN', 's3', s3WildcardCdnConfig, sid)
    insertProvider.run(4, 'OpenList mount', 'openlist', openListConfig, sid)
    // Connection 5: local at revision 1, repurposed to S3 in place. Photos
    // bound to its local snapshot must stay bound there.
    insertProvider.run(5, 'Former local', 'local', localConfig, sid)
    repurpose.run('s3', s3PlainConfig, 5)
    // Connection 6: cdnUrl '/stor' produces '/stor/...' URLs and must not
    // explain '/storage/...' rows through a bare prefix match.
    insertProvider.run(
      6,
      'S3 short prefix CDN',
      's3',
      s3ShortPrefixCdnConfig,
      sid,
    )

    const versionChain = (connectionId: number) =>
      (
        sqlite
          .prepare(
            "SELECT revision, json_extract(config, '$.provider') AS provider FROM storage_connection_versions WHERE connection_id = ? ORDER BY revision",
          )
          .all(connectionId) as Array<{ revision: number; provider: string }>
      ).map((v) => `${v.revision}:${v.provider}`)
    assert.deepEqual(versionChain(1), ['1:s3', '2:local'])
    assert.deepEqual(versionChain(5), ['1:local', '2:s3'])

    const photos: Array<{
      id: string
      conn: number | null
      revision: number
      url: string
      expectedConn: number | null
      expectedRevision: number
      expectedSourceVersion: number
    }> = [
      {
        id: 's3-relative',
        conn: 2,
        revision: 1,
        url: '/storage/a.jpg',
        expectedConn: 2,
        expectedRevision: 1,
        expectedSourceVersion: 1,
      },
      {
        id: 's3-wildcard',
        conn: 3,
        revision: 1,
        url: '/storage/w.jpg',
        expectedConn: 1,
        expectedRevision: 2,
        expectedSourceVersion: 2,
      },
      {
        id: 's3-short-prefix',
        conn: 6,
        revision: 1,
        url: '/storage/z.jpg',
        expectedConn: 1,
        expectedRevision: 2,
        expectedSourceVersion: 2,
      },
      {
        id: 'openlist-misbound',
        conn: 4,
        revision: 1,
        url: '/storage/c.jpg',
        expectedConn: 1,
        expectedRevision: 2,
        expectedSourceVersion: 2,
      },
      {
        id: 'openlist-remote',
        conn: 4,
        revision: 1,
        url: 'https://olist.example.com/d/115/photos/x.jpg',
        expectedConn: 4,
        expectedRevision: 1,
        expectedSourceVersion: 1,
      },
      {
        id: 'local-bound',
        conn: 1,
        revision: 2,
        url: '/storage/d.jpg',
        expectedConn: 1,
        expectedRevision: 2,
        expectedSourceVersion: 1,
      },
      {
        id: 'local-snapshot',
        conn: 5,
        revision: 1,
        url: '/storage/legacy.jpg',
        expectedConn: 5,
        expectedRevision: 1,
        expectedSourceVersion: 1,
      },
      {
        id: 'null-legacy',
        conn: null,
        revision: 1,
        url: '/storage/e.jpg',
        expectedConn: 1,
        expectedRevision: 2,
        expectedSourceVersion: 2,
      },
    ]
    const insertPhoto = sqlite.prepare(
      'INSERT INTO photos (id, site_id, storage_connection_id, storage_revision, original_url) VALUES (?, ?, ?, ?, ?)',
    )
    for (const photo of photos)
      insertPhoto.run(photo.id, sid, photo.conn, photo.revision, photo.url)

    // Pending jobs: one for a photo the migration rebinds, one for a photo it
    // must leave alone, plus a completed job that must never be touched.
    const insertJob = sqlite.prepare(
      'INSERT INTO pipeline_queue (resource_id, site_id, storage_connection_id, storage_revision, source_version, status) VALUES (?, ?, ?, ?, 1, ?)',
    )
    insertJob.run('openlist-misbound', sid, 4, 1, 'pending')
    insertJob.run('s3-relative', sid, 2, 1, 'pending')
    insertJob.run('openlist-misbound', sid, 4, 1, 'completed')

    const sql = readFileSync(
      './packages/database/migrations/0022_rebind_local_storage_history.sql',
      'utf8',
    )
    for (const statement of sql.split('--> statement-breakpoint'))
      sqlite.exec(statement)

    const selectBinding = sqlite.prepare(
      'SELECT storage_connection_id AS conn, storage_revision AS revision, source_version AS sv FROM photos WHERE id = ?',
    )
    for (const photo of photos) {
      const binding = selectBinding.get(photo.id) as {
        conn: number | null
        revision: number
        sv: number
      }
      assert.equal(
        binding.conn,
        photo.expectedConn,
        `connection for ${photo.id}`,
      )
      assert.equal(
        binding.revision,
        photo.expectedRevision,
        `revision for ${photo.id}`,
      )
      assert.equal(
        binding.sv,
        photo.expectedSourceVersion,
        `source_version for ${photo.id}`,
      )
    }

    const jobs = sqlite
      .prepare(
        'SELECT resource_id, status, storage_connection_id AS conn, storage_revision AS rev, source_version AS sv FROM pipeline_queue ORDER BY id',
      )
      .all() as Array<{
      resource_id: string
      status: string
      conn: number | null
      rev: number
      sv: number
    }>
    assert.deepEqual(jobs, [
      {
        resource_id: 'openlist-misbound',
        status: 'pending',
        conn: 1,
        rev: 2,
        sv: 2,
      },
      { resource_id: 's3-relative', status: 'pending', conn: 2, rev: 1, sv: 1 },
      {
        resource_id: 'openlist-misbound',
        status: 'completed',
        conn: 4,
        rev: 1,
        sv: 1,
      },
    ])
  } finally {
    sqlite.close()
  }
})
