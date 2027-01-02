import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  mediaNotModified,
  publicMediaCacheControl,
  RESTRICTED_MEDIA_CACHE_CONTROL,
} from '../apps/self-hosted/server/utils/media-cache.ts'

test('public remote media gets app-owned shared-cache policy per kind', () => {
  assert.equal(
    publicMediaCacheControl('thumbnail'),
    'public, max-age=86400, s-maxage=2592000, stale-while-revalidate=86400',
  )
  assert.equal(
    publicMediaCacheControl('original'),
    'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400',
  )
  assert.equal(
    publicMediaCacheControl('live'),
    'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400',
  )
  assert.equal(RESTRICTED_MEDIA_CACHE_CONTROL, 'private, no-store')
})

test('conditional requests match etag and last-modified validators', () => {
  assert.equal(
    mediaNotModified({ ifNoneMatch: '"abc"' }, { etag: '"abc"' }),
    true,
  )
  assert.equal(
    mediaNotModified({ ifNoneMatch: 'W/"abc"' }, { etag: '"abc"' }),
    true,
  )
  assert.equal(
    mediaNotModified({ ifNoneMatch: '"x", "abc"' }, { etag: 'W/"abc"' }),
    true,
  )
  assert.equal(mediaNotModified({ ifNoneMatch: '*' }, { etag: '"abc"' }), true)
  // Commas inside quoted ETags are part of the tag, not list separators.
  assert.equal(
    mediaNotModified({ ifNoneMatch: '"a,b"' }, { etag: '"a,b"' }),
    true,
  )
  assert.equal(
    mediaNotModified({ ifNoneMatch: '"a,*,b"' }, { etag: '"abc"' }),
    false,
  )
  assert.equal(
    mediaNotModified({ ifNoneMatch: '"x", "a,b"' }, { etag: '"a,b"' }),
    true,
  )
  assert.equal(
    mediaNotModified({ ifNoneMatch: '"other"' }, { etag: '"abc"' }),
    false,
  )
  // No upstream etag: never claim not-modified from a guess.
  assert.equal(mediaNotModified({ ifNoneMatch: '"abc"' }, {}), false)
  assert.equal(
    mediaNotModified(
      { ifModifiedSince: 'Wed, 01 Jan 2027 00:00:00 GMT' },
      { lastModified: 'Tue, 31 Dec 2026 23:59:59 GMT' },
    ),
    true,
  )
  assert.equal(
    mediaNotModified(
      { ifModifiedSince: 'Wed, 01 Jan 2027 00:00:00 GMT' },
      { lastModified: 'Wed, 01 Jan 2027 00:00:01 GMT' },
    ),
    false,
  )
  // If-None-Match takes precedence over If-Modified-Since.
  assert.equal(
    mediaNotModified(
      {
        ifNoneMatch: '"other"',
        ifModifiedSince: 'Wed, 01 Jan 2027 00:00:00 GMT',
      },
      { etag: '"abc"', lastModified: 'Tue, 31 Dec 2026 00:00:00 GMT' },
    ),
    false,
  )
  assert.equal(mediaNotModified({}, { etag: '"abc"' }), false)
})

test('image proxy wires cache policy, 304 and range exclusion', async () => {
  const route = await readFile(
    new URL(
      '../apps/self-hosted/server/routes/image/[...key].get.ts',
      import.meta.url,
    ),
    'utf8',
  )
  // Upstream cache-control is no longer forwarded for public media.
  assert.ok(!route.includes("...(restricted ? [] : ['cache-control'])"))
  assert.match(route, /publicMediaCacheControl\(kind as PublicMediaKind\)/)
  assert.match(route, /RESTRICTED_MEDIA_CACHE_CONTROL/)
  // Conditional headers are forwarded and answered with 304...
  assert.match(route, /'if-none-match', 'if-modified-since'/)
  assert.match(route, /statusCode = 304/)
  // ...but only when the request is not a Range request.
  assert.match(route, /if \(!range\) \{/)
  assert.match(route, /!range &&\n\s+\(response\.status === 304/)
  // No synthetic ETag: only upstream validators may answer 304.
  assert.ok(!route.includes('syntheticMediaEtag'))
  assert.ok(!route.includes('fallbackEtag'))
})

test('album access does not mint a session cookie for anonymous media', async () => {
  const source = await readFile(
    new URL(
      '../apps/self-hosted/server/utils/album-access.ts',
      import.meta.url,
    ),
    'utf8',
  )
  assert.match(source, /getCookie\(event, 'nuxt-session'\)/)
  assert.match(
    source,
    /hasSession \? await getUserSession\(event\) : undefined/,
  )
})

test('public media responses strip the framework session cookie', async () => {
  const route = await readFile(
    new URL(
      '../apps/self-hosted/server/routes/image/[...key].get.ts',
      import.meta.url,
    ),
    'utf8',
  )
  // Both the 304 path and the streamed 200/206 path, public only:
  // restricted responses keep their cookies and stay no-store.
  const strips = route.match(
    /if \(!restricted\) removeResponseHeader\(event, 'set-cookie'\)/g,
  )
  assert.equal(strips?.length, 2)
  const thumb = await readFile(
    new URL(
      '../apps/self-hosted/server/routes/thumb/[...thumbnailUrl].get.ts',
      import.meta.url,
    ),
    'utf8',
  )
  assert.match(thumb, /removeResponseHeader\(event, 'set-cookie'\)/)
})
