import type { OpenListStorageConfig } from '@chronoframe/contracts/storage'
import type { StorageLogger } from '../logger.ts'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type {
  StorageProvider,
  StorageObject,
  DirectUploadSetup,
} from '../interfaces.ts'

/** OpenList answers every fs API call with HTTP 200; the outcome rides in `code`. */
const API_SUCCESS = 200
const API_TIMEOUT_MS = 30_000
/** Cloud drives can be slow, so transfers get a stall allowance plus a size budget. */
const TRANSFER_STALL_MS = 30_000
const TRANSFER_BYTES_PER_SECOND = 100 * 1024
const UNKNOWN_SIZE_TIMEOUT_MS = 10 * 60_000
/** Servers predating direct upload answer with HTTP 404/405/501; do not re-probe per file. */
const DIRECT_UPLOAD_PROBE_TTL_MS = 5 * 60_000
const MAX_LIST_DEPTH = 64

/** Fixed by OpenList's API; admins never need to configure them. */
const FS_PUT = '/api/fs/put'
const FS_REMOVE = '/api/fs/remove'
const FS_GET = '/api/fs/get'
const FS_LIST = '/api/fs/list'
const FS_DIRECT_UPLOAD = '/api/fs/get_direct_upload_info'

interface OpenListEnvelope<T> {
  code: number
  message?: string
  data?: T | null
}

/** A `/api/fs/get` reply or a `/api/fs/list` entry. `name` is relative to its directory. */
interface OpenListObject {
  name?: string
  size?: number
  is_dir?: boolean
  modified?: string
  /** Driver link, proxy route or signed link through which the object is readable. */
  raw_url?: string
}

interface OpenListDirectory {
  content?: OpenListObject[] | null
}

interface OpenListDirectUploadInfo {
  upload_url?: string
  chunk_size?: number
  method?: string
  headers?: Record<string, string>
}

class OpenListError extends Error {
  constructor(
    operation: string,
    outcome: { status?: number; code?: number; detail?: string },
    subject?: string,
  ) {
    const result =
      outcome.status !== undefined
        ? `HTTP ${outcome.status}`
        : outcome.code !== undefined
          ? `code ${outcome.code}`
          : undefined
    super(
      `OpenList ${operation} failed${subject ? ` for ${subject}` : ''}` +
        (result ? ` (${result})` : '') +
        (outcome.detail ? `: ${outcome.detail}` : ''),
    )
    this.name = 'OpenListError'
  }
}

const OBJECT_NOT_FOUND_REASON =
  /^(?:(?:the\s+specified\s+)?(?:object|file|path|key)\s+(?:is\s+)?(?:not\s+found|(?:does\s+)?not\s+exist)|no\s+such\s+file(?:\s+or\s+directory)?)\.?$/i

/**
 * Drivers disagree on how a missing object is reported: `fs/get` answers
 * code 404, cloud-drive drivers code 500 "object not found". Storage-level
 * failures (e.g. "failed get storage: storage not found" when no mount
 * matches) must stay on the error path, and both `rawPath` and embedded
 * filesystem paths may contain file names that mimic missing-object wording,
 * so only the final colon-delimited error reason is matched.
 */
function isObjectNotFound(code: number, message: string): boolean {
  if (code === 404) return true
  if (code !== 500) return false
  const summary = message.replace(/;?\s*rawPath:.*$/is, '').trim()
  if (!summary || /^failed get storage\b/i.test(summary)) return false
  const reason = summary.slice(summary.lastIndexOf(':') + 1).trim()
  return OBJECT_NOT_FOUND_REASON.test(reason)
}

function isDirectUploadUnsupported(code: number, message: string): boolean {
  return (
    [404, 405, 501].includes(code) ||
    /not support|unsupported|not implement/i.test(message)
  )
}

function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (error.name === 'TimeoutError') return 'request timed out'
  // fetch reports the socket-level reason separately from its generic message.
  const reason = error.cause instanceof Error ? error.cause.message : ''
  return reason && reason !== error.message
    ? `${error.message} (${reason})`
    : error.message
}

/** A parameter-free `type/subtype`, which always passes the server's mime.ParseMediaType check. */
function isMediaType(value: string | undefined): value is string {
  return !!value && /^[a-z0-9!#$&^.+-]+\/[a-z0-9!#$&^.+-]+$/i.test(value)
}

/** Keeps upstream failure pages (proxy or WAF bodies) identifiable without flooding logs. */
function snippet(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}

function parseDate(value: string | undefined): Date | undefined {
  if (!value) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function transferTimeoutMs(size: number): number {
  return TRANSFER_STALL_MS + Math.ceil(size / TRANSFER_BYTES_PER_SECOND) * 1_000
}

/**
 * OpenListStorageProvider implements StorageProvider for the OpenList fs API.
 * Paths, auth and endpoints follow OpenList's fixed contract; only the server
 * address, root path, token and optional CDN URL are configuration.
 */
export class OpenListStorageProvider implements StorageProvider {
  config: OpenListStorageConfig
  private logger?: StorageLogger
  private directUploadUnavailableUntil = 0

  constructor(config: OpenListStorageConfig, logger?: StorageLogger) {
    this.config = config
    this.logger = logger
  }

  private get baseUrl(): string {
    return this.config.baseUrl.replace(/\/+$/, '')
  }

  /** OpenList compares the Authorization header with the token verbatim, without a Bearer prefix. */
  private get authorization(): string {
    const token = this.config.token?.trim()
    if (!token)
      throw new OpenListError('request', { detail: 'missing API token' })
    return token
  }

  private normalizedRoot(): string {
    return (this.config.rootPath || '').replace(/^\/+|\/+$/g, '')
  }

  private withRoot(key: string): string {
    const root = this.normalizedRoot()
    const trimmedKey = key.replace(/^\/+/, '')
    if (!root || trimmedKey === root || trimmedKey.startsWith(`${root}/`))
      return trimmedKey
    return `${root}/${trimmedKey}`
  }

  private toAbsolutePath(key: string): string {
    if (!key || key === '/') return '/'
    return key.startsWith('/') ? key : `/${key}`
  }

  private async send(
    operation: string,
    endpoint: string,
    init: RequestInit,
    timeoutMs: number,
    subject?: string,
  ): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', this.authorization)
    try {
      return await fetch(`${this.baseUrl}${endpoint}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new OpenListError(
        operation,
        { detail: describeFailure(error) },
        subject,
      )
    }
  }

  private async readEnvelope<T>(
    response: Response,
    operation: string,
    subject?: string,
  ): Promise<OpenListEnvelope<T>> {
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw new OpenListError(
        operation,
        { status: response.status, detail: describeFailure(error) },
        subject,
      )
    }
    if (!response.ok) {
      throw new OpenListError(
        operation,
        { status: response.status, detail: snippet(text) },
        subject,
      )
    }
    try {
      const envelope = JSON.parse(text) as OpenListEnvelope<T>
      if (typeof envelope?.code !== 'number') throw new Error('no code field')
      return envelope
    } catch {
      throw new OpenListError(
        operation,
        {
          status: response.status,
          detail: `unexpected response: ${snippet(text)}`,
        },
        subject,
      )
    }
  }

  /** POSTs a JSON body and returns the envelope, whatever code OpenList put in it. */
  private async api<T>(
    operation: string,
    endpoint: string,
    payload: unknown,
    subject?: string,
  ): Promise<OpenListEnvelope<T>> {
    const response = await this.send(
      operation,
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      API_TIMEOUT_MS,
      subject,
    )
    return this.readEnvelope<T>(response, operation, subject)
  }

  private assertSuccess(
    operation: string,
    envelope: OpenListEnvelope<unknown>,
    subject?: string,
  ): void {
    if (envelope.code === API_SUCCESS) return
    throw new OpenListError(
      operation,
      { code: envelope.code, detail: envelope.message ?? '' },
      subject,
    )
  }

  /** Resolves the metadata that doubles as the authenticated read path (see `raw_url`). */
  private async stat(rootedKey: string): Promise<OpenListObject | null> {
    const absoluteKey = this.toAbsolutePath(rootedKey)
    const envelope = await this.api<OpenListObject | null>(
      'metadata lookup',
      FS_GET,
      { path: absoluteKey, password: '' },
      absoluteKey,
    )
    if (isObjectNotFound(envelope.code, envelope.message ?? '')) return null
    this.assertSuccess('metadata lookup', envelope, absoluteKey)
    if (
      !envelope.data ||
      typeof envelope.data !== 'object' ||
      Array.isArray(envelope.data)
    ) {
      throw new OpenListError(
        'metadata lookup',
        { code: envelope.code, detail: 'missing metadata payload' },
        absoluteKey,
      )
    }
    return envelope.data
  }

  async create(
    key: string,
    fileBuffer: Buffer,
    contentType?: string,
  ): Promise<StorageObject> {
    return this.upload(
      key,
      new Uint8Array(fileBuffer),
      fileBuffer.length,
      contentType,
    )
  }

  async createFromFile(
    key: string,
    filePath: string,
    contentType: string,
  ): Promise<StorageObject> {
    const { size } = await stat(filePath)
    const source = createReadStream(filePath)
    try {
      // fetch takes a WHATWG stream; the Node stream is the same bytes under
      // a different library's type.
      const body = Readable.toWeb(source) as ReadableStream<Uint8Array>
      return await this.upload(key, body, size, contentType)
    } finally {
      source.destroy()
    }
  }

  /**
   * `PUT /api/fs/put` relays the body to the mounted driver and only answers
   * once the transfer finished, so its JSON code is the real outcome.
   */
  private async upload(
    key: string,
    body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
    size: number,
    contentType?: string,
  ): Promise<StorageObject> {
    const rootedKey = this.withRoot(key)
    const absoluteKey = this.toAbsolutePath(rootedKey)
    const streaming = body instanceof ReadableStream
    const init: RequestInit & { duplex?: 'half' } = {
      method: 'PUT',
      headers: {
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Length': String(size),
        // Read through url.PathUnescape on the server, unlike the JSON paths.
        'File-Path': encodeURIComponent(absoluteKey),
        // Reprocessing and retries republish existing keys.
        Overwrite: 'true',
      },
      body,
      // fetch requires it for stream bodies.
      ...(streaming ? { duplex: 'half' as const } : {}),
    }
    const response = await this.send(
      'upload',
      FS_PUT,
      init,
      transferTimeoutMs(size),
      absoluteKey,
    )
    this.assertSuccess(
      'upload',
      await this.readEnvelope<null>(response, 'upload', absoluteKey),
      absoluteKey,
    )
    this.logger?.success(`Uploaded object: ${absoluteKey}`)
    this.logger?.debug('OpenList upload details', {
      originalKey: key,
      rootedKey,
      absoluteKey,
      rootPath: this.normalizedRoot(),
    })
    return { key: rootedKey, size, lastModified: new Date() }
  }

  async delete(key: string): Promise<void> {
    const rootedKey = this.withRoot(key)
    const slash = rootedKey.lastIndexOf('/')
    // fs/remove addresses an object by its directory and name.
    const dir = this.toAbsolutePath(
      slash >= 0 ? rootedKey.slice(0, slash) : this.normalizedRoot(),
    )
    const absoluteKey = this.toAbsolutePath(rootedKey)
    const envelope = await this.api<null>(
      'delete',
      FS_REMOVE,
      { dir, names: [slash >= 0 ? rootedKey.slice(slash + 1) : rootedKey] },
      absoluteKey,
    )
    // Removing an object that is already absent is the outcome delete() promises.
    if (isObjectNotFound(envelope.code, envelope.message ?? '')) return
    this.assertSuccess('delete', envelope, absoluteKey)
    this.logger?.success(`Deleted object: ${absoluteKey}`)
  }

  async prepareDirectUpload(
    key: string,
    size: number,
    contentType?: string,
  ): Promise<DirectUploadSetup | null> {
    const absoluteKey = this.toAbsolutePath(this.withRoot(key))
    if (Date.now() < this.directUploadUnavailableUntil) return null
    const rejectRoute = () => {
      this.directUploadUnavailableUntil =
        Date.now() + DIRECT_UPLOAD_PROBE_TTL_MS
      return null
    }

    const operation = 'direct upload probe'
    const response = await this.send(
      operation,
      FS_DIRECT_UPLOAD,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Match upload() and FsGetDirectUploadInfo so re-uploads aren't rejected as existing.
          Overwrite: 'true',
        },
        body: JSON.stringify({
          // This handler also runs url.PathUnescape, unlike the other fs routes.
          path: encodeURIComponent(path.posix.dirname(absoluteKey)),
          file_name: path.posix.basename(absoluteKey),
          file_size: size,
          // The server validates the media type, so an unusable one is omitted.
          content_type: isMediaType(contentType) ? contentType : undefined,
          tool: 'HttpDirect',
        }),
      },
      API_TIMEOUT_MS,
      absoluteKey,
    )
    // Servers predating the endpoint answer with an HTTP status, never a JSON code.
    if ([404, 405, 501].includes(response.status)) return rejectRoute()
    const envelope = await this.readEnvelope<OpenListDirectUploadInfo | null>(
      response,
      operation,
      absoluteKey,
    )
    if (envelope.code !== API_SUCCESS) {
      // Driver-level refusals must not poison other mounts or .balance drivers.
      if (isDirectUploadUnsupported(envelope.code, envelope.message ?? ''))
        return null
      throw new OpenListError(
        operation,
        { code: envelope.code, detail: envelope.message ?? '' },
        absoluteKey,
      )
    }
    const info = envelope.data
    if (!info?.upload_url) return null
    const method = info.method?.toUpperCase() || 'PUT'
    if (method !== 'PUT' && method !== 'POST') return null
    let uploadUrl: URL
    try {
      uploadUrl = new URL(info.upload_url)
    } catch {
      throw new OpenListError(
        operation,
        { detail: 'invalid upload URL' },
        absoluteKey,
      )
    }
    if (!['http:', 'https:'].includes(uploadUrl.protocol))
      throw new OpenListError(
        operation,
        { detail: 'invalid upload URL protocol' },
        absoluteKey,
      )
    let headers: Record<string, string> | undefined
    if (info.headers !== undefined && info.headers !== null) {
      if (
        typeof info.headers !== 'object' ||
        Array.isArray(info.headers) ||
        Object.values(info.headers).some((value) => typeof value !== 'string')
      ) {
        throw new OpenListError(
          operation,
          { detail: 'invalid upload headers' },
          absoluteKey,
        )
      }
      headers = info.headers
    }
    const token = this.authorization
    if (
      info.upload_url.includes(token) ||
      Object.values(headers || {}).some((value) => value.includes(token))
    ) {
      throw new OpenListError(
        operation,
        { detail: 'response would expose the server credential' },
        absoluteKey,
      )
    }

    const setup = {
      url: info.upload_url,
      method: method as 'PUT' | 'POST',
      headers,
    }
    const chunkSize = info.chunk_size ?? 0
    if (chunkSize > 0) {
      if (!Number.isSafeInteger(chunkSize))
        throw new OpenListError(
          operation,
          { detail: 'invalid chunk size' },
          absoluteKey,
        )
      // OpenList's HttpDirect protocol uses sequential Content-Range requests.
      // It does not advertise random-order/concurrent writes to this URL.
      return { mode: 'range', partSize: chunkSize, ...setup }
    }
    return { mode: 'single', ...setup }
  }

  async get(key: string): Promise<Buffer | null> {
    const rootedKey = this.withRoot(key)
    const absoluteKey = this.toAbsolutePath(rootedKey)
    const node = await this.stat(rootedKey)
    if (!node || node.is_dir) return null
    // raw_url already targets the driver, a proxy route or a signed link, so
    // the server credential must not travel with it.
    const rawUrl = typeof node.raw_url === 'string' ? node.raw_url.trim() : ''
    if (!rawUrl) {
      throw new OpenListError(
        'download',
        { detail: 'missing raw_url in metadata' },
        absoluteKey,
      )
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl)
    } catch {
      throw new OpenListError(
        'download',
        { detail: 'invalid download URL' },
        absoluteKey,
      )
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new OpenListError(
        'download',
        { detail: 'invalid download URL protocol' },
        absoluteKey,
      )
    }
    const size = typeof node.size === 'number' && node.size > 0 ? node.size : 0
    let response: Response
    try {
      response = await fetch(parsedUrl.toString(), {
        signal: AbortSignal.timeout(
          size > 0 ? transferTimeoutMs(size) : UNKNOWN_SIZE_TIMEOUT_MS,
        ),
      })
    } catch (error) {
      throw new OpenListError(
        'download',
        { detail: describeFailure(error) },
        absoluteKey,
      )
    }
    return this.readDownload(response, absoluteKey)
  }

  private async readDownload(
    response: Response,
    subject: string,
  ): Promise<Buffer | null> {
    if (response.status === 404) return null
    if (!response.ok)
      throw new OpenListError('download', { status: response.status }, subject)
    try {
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      throw new OpenListError(
        'download',
        { status: response.status, detail: describeFailure(error) },
        subject,
      )
    }
  }

  getPublicUrl(key: string): string {
    const base = (
      this.config.cdnUrl || (this.baseUrl ? `${this.baseUrl}/d` : '')
    ).replace(/\/+$/, '')
    if (!base) return ''
    return `${base}/${this.withRoot(key)
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`
  }

  async getFileMeta(key: string): Promise<StorageObject | null> {
    const rootedKey = this.withRoot(key)
    const node = await this.stat(rootedKey)
    if (!node || node.is_dir) return null
    const object: StorageObject = { key: rootedKey }
    if (typeof node.size === 'number') object.size = node.size
    const lastModified = parseDate(node.modified)
    if (lastModified) object.lastModified = lastModified
    return object
  }

  async listAll(): Promise<StorageObject[]> {
    const results: StorageObject[] = []
    const root = this.normalizedRoot()

    const walk = async (
      directory: string,
      relative: string,
      depth: number,
    ): Promise<void> => {
      // A mount that shows its own parent keeps extending the path, so only a
      // depth bound ends it.
      if (depth > MAX_LIST_DEPTH)
        throw new OpenListError(
          'list',
          { detail: `directory nesting exceeds ${MAX_LIST_DEPTH} levels` },
          directory,
        )
      const envelope = await this.api<OpenListDirectory>(
        'list',
        FS_LIST,
        {
          path: directory,
          password: '',
          // Zero returns the whole directory; fs/list pages otherwise.
          per_page: 0,
        },
        directory,
      )
      // An absent root simply holds nothing yet.
      if (isObjectNotFound(envelope.code, envelope.message ?? '')) return
      this.assertSuccess('list', envelope, directory)
      if (
        !envelope.data ||
        typeof envelope.data !== 'object' ||
        Array.isArray(envelope.data)
      ) {
        throw new OpenListError(
          'list',
          { code: envelope.code, detail: 'missing directory payload' },
          directory,
        )
      }
      for (const entry of envelope.data.content ?? []) {
        if (
          !entry.name ||
          entry.name === '.' ||
          entry.name === '..' ||
          entry.name.includes('/') ||
          entry.name.includes('\\')
        )
          continue
        const entryKey = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.is_dir) {
          await walk(
            path.posix.join(directory, entry.name),
            entryKey,
            depth + 1,
          )
          continue
        }
        const object: StorageObject = { key: entryKey }
        if (typeof entry.size === 'number') object.size = entry.size
        const lastModified = parseDate(entry.modified)
        if (lastModified) object.lastModified = lastModified
        results.push(object)
      }
    }

    await walk(this.toAbsolutePath(root), root, 0)
    return results
  }

  async listImages(): Promise<StorageObject[]> {
    const all = await this.listAll()
    return all.filter((obj) =>
      /\.(jpe?g|jxl|png|webp|gif|bmp|tiff?|heic|heif)$/i.test(obj.key),
    )
  }
}
