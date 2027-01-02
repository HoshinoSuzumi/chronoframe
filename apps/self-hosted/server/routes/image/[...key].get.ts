import {
  storageForPhoto,
  storageForReference,
} from '../../utils/object-storage'
import { and as siteAnd, eq as siteEq } from 'drizzle-orm'
import { DEFAULT_SITE } from '@chronoframe/core'
import { heifContentType, serveLocalMedia } from '../../utils/local-media'
import { requireAdminSession } from '../../utils/require-admin'
import { eq } from 'drizzle-orm'
import { Readable } from 'node:stream'
import { assertPhotoAccess } from '../../utils/album-access'
import {
  mediaNotModified,
  publicMediaCacheControl,
  RESTRICTED_MEDIA_CACHE_CONTROL,
  syntheticMediaEtag,
  type PublicMediaKind,
} from '../../utils/media-cache'
import { tables, useDB } from '../../utils/db'

export default eventHandler(async (event) => {
  let { storageProvider } = useStorageProvider(event)
  const key = getRouterParam(event, 'key')

  if (!key) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid key' })
  }
  const decodedKey = decodeURIComponent(key)
  const cleanKey = decodedKey
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+/, '')
  if (decodedKey !== cleanKey) {
    throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
  }
  if (cleanKey.split('/').some((part) => part === '..' || part === '.')) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid key' })
  }

  const protectedMatch =
    /^__photo__\/([^/]+)\/(original|thumbnail|live|source)$/.exec(decodedKey)
  if (protectedMatch) {
    const [, photoId, kind] = protectedMatch
    const photo = useDB()
      .select()
      .from(tables.photos)
      .where(
        siteAnd(
          eq(tables.photos.id, photoId),
          siteEq(tables.photos.siteId, DEFAULT_SITE.id),
        ),
      )
      .get()
    if (!photo) {
      throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
    }
    if (kind === 'source') {
      const sourceKey = photo.storageKey
      const heifType = heifContentType(sourceKey)
      if (!sourceKey || (!heifType && !/\.jxl$/i.test(sourceKey)))
        throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
      // HEIF sources can contain private metadata omitted from the display JPEG.
      if (heifType) await requireAdminSession(event)
      const accessKey = sourceKey.replace(/^\/+/, '')
      await assertPhotoAccess(event, accessKey, true)
      storageProvider = await storageForReference(photo, storageProvider)
      if (storageProvider.config?.provider === 'local')
        return serveLocalMedia(event, storageProvider.config, accessKey, true)
      const source = await storageProvider.get(sourceKey)
      if (!source)
        throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
      setHeader(event, 'Cache-Control', 'private, no-store')
      setHeader(event, 'Content-Type', heifType ?? 'image/jxl')
      return source
    }

    const restricted = await assertPhotoAccess(event, photo.id)
    storageProvider = await storageForPhoto(photo.id, storageProvider)

    const targetUrl =
      kind === 'original'
        ? photo.originalUrl
        : kind === 'thumbnail'
          ? photo.thumbnailUrl
          : photo.livePhotoVideoUrl
    if (!targetUrl) {
      throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
    }

    if (
      storageProvider.config?.provider === 'local' &&
      /^\/(?:storage|image)\//.test(targetUrl)
    ) {
      const localKey = decodeURIComponent(
        targetUrl.replace(/^\/(?:storage|image)\//, ''),
      )
      const targetRestricted = await assertPhotoAccess(event, localKey)
      return serveLocalMedia(
        event,
        storageProvider.config,
        localKey,
        restricted || targetRestricted,
      )
    }

    const absoluteTarget = new URL(targetUrl, getRequestURL(event)).toString()
    // The app decides cacheability from album visibility; the upstream
    // storage's own Cache-Control (often private) is not forwarded.
    const cacheControl = restricted
      ? RESTRICTED_MEDIA_CACHE_CONTROL
      : publicMediaCacheControl(kind as PublicMediaKind)
    const range = getHeader(event, 'range')
    const ifNoneMatch = getHeader(event, 'if-none-match')
    // Some upstreams send no validators at all; a synthetic weak ETag
    // lets revalidation answer 304 without touching the storage.
    const fallbackEtag = syntheticMediaEtag([
      photo.id,
      kind,
      targetUrl,
      String(photo.sourceVersion),
      String(photo.storageRevision),
    ])
    if (!range && mediaNotModified({ ifNoneMatch }, { etag: fallbackEtag })) {
      event.node.res.statusCode = 304
      setHeader(event, 'Cache-Control', cacheControl)
      setHeader(event, 'ETag', fallbackEtag)
      return null
    }
    const cookie = getHeader(event, 'cookie')
    const headers: Record<string, string> = {}
    if (cookie && targetUrl.startsWith('/')) headers.cookie = cookie
    for (const name of ['range', 'if-range']) {
      const value = getHeader(event, name)
      if (value) headers[name] = value
    }
    // Conditional requests only make sense for full-object responses;
    // a Range request needs bytes, never a bare 304.
    if (!range) {
      for (const name of ['if-none-match', 'if-modified-since']) {
        const value = getHeader(event, name)
        if (value) headers[name] = value
      }
    }
    const response = await fetch(
      absoluteTarget,
      Object.keys(headers).length ? { headers } : undefined,
    )
    if (!response.ok && response.status !== 304) {
      throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
    }
    const etag = response.headers.get('etag') ?? fallbackEtag
    const lastModified = response.headers.get('last-modified')
    if (
      !range &&
      (response.status === 304 ||
        mediaNotModified(
          {
            ifNoneMatch: getHeader(event, 'if-none-match'),
            ifModifiedSince: getHeader(event, 'if-modified-since'),
          },
          { etag, lastModified },
        ))
    ) {
      await response.body?.cancel().catch(() => {})
      event.node.res.statusCode = 304
      setHeader(event, 'Cache-Control', cacheControl)
      setHeader(event, 'ETag', etag)
      if (lastModified) setHeader(event, 'Last-Modified', lastModified)
      return null
    }
    event.node.res.statusCode = response.status
    for (const name of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'content-disposition',
      'etag',
      'last-modified',
    ]) {
      const value = response.headers.get(name)
      if (value) setHeader(event, name, value)
    }
    setHeader(event, 'Cache-Control', cacheControl)
    setHeader(event, 'ETag', etag)
    if (!response.body) {
      throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
    }
    return sendStream(event, Readable.fromWeb(response.body))
  }

  const restricted = await assertPhotoAccess(event, cleanKey)
  if (restricted) setHeader(event, 'Cache-Control', 'private, no-store')

  const photo = await storageProvider.get(cleanKey)
  if (!photo) {
    throw createError({ statusCode: 404, statusMessage: 'Photo not found' })
  }
  logger.chrono.info('Serve image from key', key)
  return photo
})
