import type { OpenListStorageConfig } from '@chronoframe/contracts/storage'
import type { StorageLogger } from '../logger.ts'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type {
  StorageProvider,
  StorageObject,
  DirectUploadSetup,
} from '../interfaces.ts'
import path from 'node:path'

/**
 * OpenListStorageProvider implements StorageProvider for OpenList API.
 * Since OpenList API endpoints may vary by deployment, we keep them configurable.
 */
export class OpenListStorageProvider implements StorageProvider {
  config: OpenListStorageConfig
  private logger?: StorageLogger
  private token?: string

  constructor(config: OpenListStorageConfig, logger?: StorageLogger) {
    this.config = config
    this.logger = logger
  }

  private get baseUrl() {
    return this.config.baseUrl.replace(/\/$/, '')
  }

  private get pathField(): string {
    return this.config.pathField || 'path'
  }

  private async ensureAuthToken(): Promise<string> {
    if (this.token) return this.token
    if (this.config.token) {
      this.token = this.config.token
      return this.token
    }

    throw new Error(
      'OpenList auth requires a token. Please configure NUXT_PROVIDER_OPENLIST_TOKEN.',
    )
  }

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const token = await this.ensureAuthToken()
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
      Authorization: token,
    }
    return fetch(url, { ...init, headers })
  }

  private normalizedRoot(): string {
    return (this.config.rootPath || '').replace(/\/+$/g, '').replace(/^\/+/, '')
  }

  private withRoot(key: string): string {
    const root = this.normalizedRoot()
    const trimmedKey = key.replace(/^\/+/, '')
    if (!root) {
      return trimmedKey
    }
    if (trimmedKey === root || trimmedKey.startsWith(`${root}/`)) {
      return trimmedKey
    }
    return `${root}/${trimmedKey}`
  }

  private toAbsolutePath(key: string): string {
    if (!key || key === '/') {
      return '/'
    }
    return key.startsWith('/') ? key : `/${key}`
  }

  async create(
    key: string,
    fileBuffer: Buffer,
    contentType?: string,
  ): Promise<StorageObject> {
    const rootedKey = this.withRoot(key)
    const absoluteKey = this.toAbsolutePath(rootedKey)
    const uploadPath = this.config.uploadEndpoint || '/api/fs/put'

    const resp = await this.request(uploadPath, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Length': String(fileBuffer.length),
        'File-Path': encodeURIComponent(absoluteKey),
      },
      body: new Uint8Array(fileBuffer),
    })

    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      this.logger?.error('OpenList upload failed', {
        status: resp.status,
        body: text,
      })
      throw new Error(`OpenList upload failed: ${resp.status}`)
    }

    this.logger?.success(`Uploaded object: ${absoluteKey}`)
    this.logger?.debug?.('OpenList upload details', {
      originalKey: key,
      rootedKey,
      absoluteKey,
      rootPath: this.normalizedRoot(),
    })

    const meta = await this.getFileMeta(rootedKey).catch((error) => {
      this.logger?.warn('Uploaded object metadata lookup failed:', error)
      return null
    })
    return (
      meta || {
        key: rootedKey,
        size: fileBuffer.length,
        lastModified: new Date(),
      }
    )
  }

  async delete(key: string): Promise<void> {
    const deletePath = this.config.deleteEndpoint || '/api/fs/remove'
    const urlPath = `${deletePath}`
    const rootedKey = this.withRoot(key)
    const normalized = rootedKey.replace(/^\/+/, '')
    const slashIdx = normalized.lastIndexOf('/')
    const dir = this.toAbsolutePath(
      slashIdx >= 0 ? normalized.slice(0, slashIdx) : this.normalizedRoot(),
    )
    const name = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
    const body = { dir, names: [name] }

    const resp = await this.request(urlPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      this.logger?.error('OpenList delete failed', {
        status: resp.status,
        body: text,
      })
      throw new Error(`OpenList delete failed: ${resp.status}`)
    }
    this.logger?.success(`Deleted object: ${key}`)
  }

  async createFromFile(
    key: string,
    filePath: string,
    contentType: string,
  ): Promise<StorageObject> {
    const { size } = await stat(filePath)
    const body = createReadStream(filePath)
    try {
      const init = {
        method: 'PUT',
        duplex: 'half',
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(size),
          'File-Path': encodeURIComponent(
            this.toAbsolutePath(this.withRoot(key)),
          ),
        },
        body,
      }
      const response = await this.request(
        this.config.uploadEndpoint || '/api/fs/put',
        init as unknown as RequestInit,
      )
      if (!response.ok)
        throw new Error(`OpenList upload failed: ${response.status}`)
      const result = (await response.json()) as {
        code?: number
        message?: string
      }
      if (result.code !== undefined && result.code !== 200)
        throw new Error(result.message || 'OpenList upload failed')
      return { key: this.withRoot(key), size }
    } finally {
      body.destroy()
    }
  }

  async prepareDirectUpload(
    key: string,
    size: number,
  ): Promise<DirectUploadSetup | null> {
    const absoluteKey = this.toAbsolutePath(this.withRoot(key))
    const response = await this.request('/api/fs/get_direct_upload_info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: path.posix.dirname(absoluteKey),
        file_name: path.posix.basename(absoluteKey),
        file_size: size,
        tool: 'HttpDirect',
      }),
    })
    if ([404, 405, 501].includes(response.status)) return null
    if (!response.ok)
      throw new Error(
        `OpenList direct upload preparation failed: ${response.status}`,
      )
    const result = (await response.json()) as {
      code: number
      message?: string
      data?: {
        upload_url?: string
        chunk_size?: number
        method?: string
        headers?: Record<string, string>
      } | null
    }
    if (result.code !== 200) {
      if (
        [404, 405, 501].includes(result.code) ||
        /not supported|unsupported|not implement/i.test(result.message || '')
      )
        return null
      throw new Error(
        result.message || 'OpenList direct upload preparation failed',
      )
    }
    const info = result.data
    if (!info?.upload_url) return null
    if (info.method && !['PUT', 'POST'].includes(info.method.toUpperCase()))
      return null
    const url = new URL(info.upload_url)
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error('Invalid OpenList upload URL')
    const token = await this.ensureAuthToken()
    if (
      info.upload_url.includes(token) ||
      Object.values(info.headers || {}).some((value) => value.includes(token))
    ) {
      throw new Error('OpenList direct upload returned the server credential')
    }
    const common = {
      url: info.upload_url,
      method: (info.method?.toUpperCase() || 'PUT') as 'PUT' | 'POST',
      headers: info.headers,
    }
    if ((info.chunk_size ?? 0) > 0) {
      if (!Number.isSafeInteger(info.chunk_size))
        throw new Error('Invalid OpenList upload chunk size')
      // OpenList's HttpDirect protocol uses sequential Content-Range requests.
      // It does not advertise random-order/concurrent writes to this URL.
      return { mode: 'range', partSize: info.chunk_size!, ...common }
    }
    return { mode: 'single', ...common }
  }

  async get(key: string): Promise<Buffer | null> {
    // If download endpoint is not provided, try to resolve raw_url via meta and fetch it
    const downloadPath = this.config.downloadEndpoint
    if (!downloadPath) {
      const info = await this.getFileMeta(this.withRoot(key))
      const rawUrl = (info as any)?.raw_url || undefined
      if (!rawUrl) return null
      const resp = await fetch(rawUrl)
      if (!resp.ok) return null
      const arrayBuffer = await resp.arrayBuffer().catch(() => null)
      if (!arrayBuffer) return null
      return Buffer.from(arrayBuffer)
    }

    const rootedKey = this.withRoot(key)
    const urlPath = `${downloadPath}?${encodeURIComponent(this.pathField)}=${encodeURIComponent(rootedKey)}`
    const resp = await this.request(urlPath, { method: 'GET' })
    if (!resp.ok) return null
    const arrayBuffer = await resp.arrayBuffer().catch(() => null)
    if (!arrayBuffer) return null
    return Buffer.from(arrayBuffer)
  }

  getPublicUrl(key: string): string {
    const rootedKey = this.withRoot(key)
    const { cdnUrl, baseUrl } = this.config
    const base = cdnUrl || (baseUrl ? `${baseUrl.replace(/\/$/, '')}/d` : '')
    if (!base) {
      return ''
    }
    return `${base.replace(/\/$/, '')}/${rootedKey}`
  }

  async getFileMeta(key: string): Promise<StorageObject | null> {
    const metaPath =
      this.config.metaEndpoint || this.config.downloadEndpoint || '/api/fs/get'
    const rootedKey = this.withRoot(key)
    const urlPath = metaPath
    const payload: Record<string, any> = {
      [this.pathField]: this.toAbsolutePath(rootedKey),
      password: '',
      page: 1,
      per_page: 0,
      refresh: false,
    }
    const resp = await this.request(urlPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      this.logger?.error('OpenList get file meta failed', {
        status: resp.status,
        body: text,
      })
      if (resp.status === 404) return null
      throw new Error(`OpenList metadata request failed: ${resp.status}`)
    }

    const data = (await resp.json().catch(() => null)) as any
    if (!data) throw new Error('Invalid OpenList metadata response')
    if (typeof data.code === 'number' && data.code !== 200) {
      if (data.code === 404) return null
      // Cloud-drive backends such as 115 or Google Drive report missing
      // objects as code 500 "object not found" instead of 404. Treat that
      // object-level shape as absent, but keep storage-level failures (e.g.
      // "failed get storage: storage not found", raised when no mount
      // matches) on the error path. rawPath echoes the requested path and
      // may embed file names that mimic either pattern, so match only the
      // driver-authored message prefix.
      if (data.code === 500) {
        const summary = String(data.message ?? '').replace(
          /;?\s*rawPath:.*$/is,
          '',
        )
        if (
          !/failed get storage|storage not found/i.test(summary) &&
          /(?:object|file|record) not found|no such file|not exist/i.test(
            summary,
          )
        )
          return null
      }
      throw new Error(`OpenList metadata error: ${data.code}`)
    }
    const node = data?.data || {}
    const size = node?.size
    const modified = node?.modified || node?.lastModified
    const etag = node?.etag
    const rawUrl = node?.raw_url
    const result: StorageObject = {
      key: rootedKey,
      size: typeof size === 'number' ? size : undefined,
      lastModified: modified ? new Date(modified) : undefined,
      etag: typeof etag === 'string' ? etag : undefined,
    }
    // Attach raw_url as non-standard property for internal usage
    ;(result as any).raw_url = typeof rawUrl === 'string' ? rawUrl : undefined
    return result
  }

  async listAll(): Promise<StorageObject[]> {
    // Listing API not provided explicitly; return empty array by default.
    // You can configure custom list endpoint and parsing later.
    const listPath = this.config.listEndpoint
    if (!listPath) return []

    const payload: Record<string, any> = {
      [this.pathField]: this.toAbsolutePath(this.normalizedRoot()),
      password: '',
      page: 1,
      per_page: 0,
      refresh: false,
    }
    const resp = await this.request(listPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!resp.ok) return []
    const data = (await resp.json().catch(() => null)) as any
    const items: any[] = data?.data || data || []
    return items
      .map((item) => {
        const rawKey = item?.path || item?.key || item?.name
        if (!rawKey) return null
        const rootedKey = this.withRoot(rawKey)
        const size = item?.size
        const lastModified = item?.modified || item?.lastModified || item?.mtime
        const etag = item?.etag
        return {
          key: rootedKey,
          size: typeof size === 'number' ? size : undefined,
          lastModified: lastModified ? new Date(lastModified) : undefined,
          etag: typeof etag === 'string' ? etag : undefined,
        } as StorageObject
      })
      .filter(Boolean) as StorageObject[]
  }

  async listImages(): Promise<StorageObject[]> {
    const all = await this.listAll()
    return all.filter((obj) =>
      /\.(jpe?g|jxl|png|webp|gif|bmp|tiff?|heic|heif)$/i.test(obj.key),
    )
  }
}
