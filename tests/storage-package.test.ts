import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { once } from 'node:events'
import {
  StorageManager,
  LocalStorageProvider,
  S3StorageProvider,
  OpenListStorageProvider,
  type OpenListStorageConfig,
} from '@chronoframe/storage'

test('Local provider reads, lists, streams and deletes through an isolated manager', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chronoframe-storage-'))
  try {
    const manager = new StorageManager({
      provider: 'local',
      basePath: directory,
      prefix: 'photos',
      baseUrl: '/storage',
    })
    const provider = manager.getProvider<LocalStorageProvider>()
    const body = Buffer.from('image-body')
    const object = await provider.create('album/pic.jpg', body)
    assert.equal(object.key, 'photos/album/pic.jpg')
    assert.deepEqual(await provider.get(object.key), body)
    assert.equal((await provider.getFileMeta(object.key))?.size, body.length)
    assert.equal(
      provider.getPublicUrl(object.key),
      '/storage/photos/album/pic.jpg',
    )
    const source = path.join(directory, 'source.bin')
    await writeFile(source, body)
    await provider.createFromFile('copy.webp', source)
    assert.deepEqual((await provider.listImages()).map((o) => o.key).sort(), [
      'photos/album/pic.jpg',
      'photos/copy.webp',
    ])
    await provider.delete(object.key)
    assert.equal(await provider.get(object.key), null)
    assert.equal(await provider.getFileMeta(object.key), null)
    const events: string[] = []
    manager.on('provider-changed', (event) => {
      events.push(event.type)
    })
    await manager.registerProvider({
      provider: 'local',
      basePath: directory,
      prefix: 'other',
    })
    assert.deepEqual(events, ['provider-changed'])
    assert.equal(await manager.getProvider().get('copy.webp'), null)
    assert.deepEqual(
      await provider.get('copy.webp'),
      body,
      'existing instance retains its configuration',
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('S3 exports sign browser direct uploads without Nuxt globals or a network call', async () => {
  const provider = new S3StorageProvider({
    provider: 's3',
    bucket: 'photos',
    region: 'auto',
    endpoint: 'https://s3.example.com',
    accessKeyId: 'fixture-key',
    secretAccessKey: 'fixture-secret',
    forcePathStyle: true,
  })
  const plan = await provider.prepareDirectUpload(
    'album/test.jpg',
    1024,
    'image/jpeg',
  )
  assert.equal(plan.mode, 'single')
  if (plan.mode !== 'single') throw new Error('Expected single upload')
  const url = new URL(plan.url)
  assert.equal(url.pathname, '/photos/album/test.jpg')
  assert.ok(url.searchParams.get('X-Amz-Signature'))
  assert.equal(
    provider.getPublicUrl('album/test.jpg'),
    'https://s3.example.com/photos/album/test.jpg',
  )
})

test('OpenList preserves its HTTP upload, metadata, download and delete protocol', async () => {
  let stored: Buffer | null = null
  const received: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    const address = server.address() as { port: number }
    received.push(req.url || '')
    if (req.url === '/raw') {
      // The driver link is followed without the server token.
      assert.equal(req.headers.authorization, undefined)
      res.end(stored)
      return
    }
    assert.equal(req.headers.authorization, 'fixture-token')
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/fs/put') {
      assert.equal(
        decodeURIComponent(String(req.headers['file-path'])),
        '/photos/test.jpg',
      )
      assert.equal(req.headers.overwrite, 'true')
      stored = body
      res.end(JSON.stringify({ code: 200 }))
    } else if (req.url === '/api/fs/get') {
      const requested = JSON.parse(body.toString()).path
      if (requested === '/photos/missing.mov') {
        // Cloud-drive drivers report absent objects as code 500.
        res.end(JSON.stringify({ code: 500, message: 'object not found' }))
      } else if (requested === '/photos/broken-mount.MOV') {
        // Missing-mount lookups are storage-level failures, not absence,
        // even when the embedded rawPath mimics an object-not-found shape.
        res.end(
          JSON.stringify({
            code: 500,
            message:
              'failed get storage: storage not found; rawPath: /photos/file not found.MOV',
          }),
        )
      } else if (requested === '/photos/weird-name.MOV') {
        // Object absence whose rawPath embeds storage-level wording.
        res.end(
          JSON.stringify({
            code: 500,
            message: 'object not found; rawPath: /photos/storage not found.MOV',
          }),
        )
      } else if (stored && requested === '/photos/test.jpg') {
        res.end(
          JSON.stringify({
            code: 200,
            data: {
              size: stored.length,
              modified: '2026-01-02T00:00:00Z',
              raw_url: `http://127.0.0.1:${address.port}/raw`,
            },
          }),
        )
      } else {
        res.end(JSON.stringify({ code: 404 }))
      }
    } else if (req.url === '/api/fs/remove') {
      assert.deepEqual(JSON.parse(body.toString()), {
        dir: '/photos',
        names: ['test.jpg'],
      })
      const existed = stored !== null
      stored = null
      res.end(
        JSON.stringify(
          existed
            ? { code: 200 }
            : // Cloud drivers report a missing target as an object-level error.
              { code: 500, message: 'object not found' },
        ),
      )
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address() as { port: number }
    const provider = new OpenListStorageProvider({
      provider: 'openlist',
      baseUrl: `http://127.0.0.1:${address.port}`,
      rootPath: '/photos',
      token: 'fixture-token',
    })
    const body = Buffer.from('fixture-image')
    const object = await provider.create('test.jpg', body, 'image/jpeg')
    assert.equal(object.key, 'photos/test.jpg')
    assert.equal(object.size, body.length)
    // fs/put only answers once the transfer finished, so no metadata
    // round-trip is needed to confirm it.
    assert.deepEqual(received, ['/api/fs/put'])
    assert.deepEqual(await provider.get(object.key), body)
    assert.deepEqual(received, ['/api/fs/put', '/api/fs/get', '/raw'])
    assert.equal((await provider.getFileMeta(object.key))?.size, body.length)
    await provider.delete(object.key)
    // Removing an object that is already absent still resolves.
    await provider.delete(object.key)
    assert.equal(await provider.get(object.key), null)
    assert.equal(await provider.getFileMeta(object.key), null)
    assert.equal(await provider.getFileMeta('missing.mov'), null)
    assert.equal(await provider.getFileMeta('weird-name.MOV'), null)
    await assert.rejects(
      () => provider.getFileMeta('broken-mount.MOV'),
      /OpenList metadata lookup failed for \/photos\/broken-mount\.MOV \(code 500\): failed get storage: storage not found/,
    )
    assert.equal(received.filter((url) => url === '/api/fs/remove').length, 2)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('OpenList treats only explicit missing-object metadata as absent', async (t) => {
  let response: Response
  const fetchMetadata = t.mock.method(globalThis, 'fetch', async () => response)
  const provider = new OpenListStorageProvider({
    provider: 'openlist',
    baseUrl: 'https://openlist.example',
    rootPath: '/photos',
    token: 'fixture-token',
  })

  for (const body of [
    { code: 500, message: 'object not found' },
    { code: 500, message: ' Object Not Found ' },
    { code: 500, message: 'file does not exist' },
    {
      code: 500,
      message: 'open /photos/missing.mov: no such file or directory',
    },
    {
      code: 500,
      message:
        'failed to get obj: stat /data/file not found/a.jpg: no such file or directory',
    },
    { code: 404 },
  ]) {
    response = Response.json(body)
    assert.equal(await provider.getFileMeta('missing.mov'), null)
  }
  // OpenList always answers /api/fs/get with HTTP 200 JSON envelopes, so an
  // HTTP 404 indicates an endpoint or proxy error rather than an absent object.
  response = new Response(null, { status: 404 })
  await assert.rejects(
    provider.getFileMeta('missing.mov'),
    /OpenList metadata lookup failed for \/photos\/missing\.mov \(HTTP 404\)/,
  )

  for (const message of [
    'failed get storage: storage not found',
    'permission denied: rawPath: /object not found',
    'failed to get obj: stat /data/normal/a.jpg: permission denied',
    'failed to get obj: stat /data/file not found/a.jpg: permission denied',
    'The specified bucket does not exist',
    'storage does not exist',
    'mount does not exist',
    'record not found',
    'upstream unavailable',
    undefined,
  ]) {
    response = Response.json({ code: 500, message })
    await assert.rejects(
      provider.getFileMeta('video.mov'),
      /OpenList metadata lookup failed for \/photos\/video\.mov \(code 500\)/,
    )
  }
  for (const body of [{ code: 200 }, { code: 200, data: null }]) {
    response = Response.json(body)
    await assert.rejects(
      provider.getFileMeta('video.mov'),
      /missing metadata payload/,
    )
  }
  response = Response.json({ code: 403, message: 'object not found' })
  await assert.rejects(
    provider.getFileMeta('video.mov'),
    /OpenList metadata lookup failed for \/photos\/video\.mov \(code 403\)/,
  )
  response = Response.json(
    { code: 500, message: 'object not found' },
    { status: 500 },
  )
  await assert.rejects(
    provider.getFileMeta('video.mov'),
    /OpenList metadata lookup failed for \/photos\/video\.mov \(HTTP 500\)/,
  )
  fetchMetadata.mock.mockImplementationOnce(async () => {
    throw new TypeError('network unavailable')
  })
  await assert.rejects(provider.getFileMeta('video.mov'), /network unavailable/)
})

interface OpenListRequest {
  url: string
  body: string
  headers: IncomingHttpHeaders
}

interface OpenListReply {
  status?: number
  type?: string
  body: string
}

const openListJson = (value: unknown, status = 200): OpenListReply => ({
  status,
  body: JSON.stringify(value),
})

/** An OpenList stand-in: replies are scripted by the test and every request is recorded. */
async function mockOpenList(
  respond: (request: OpenListRequest) => OpenListReply,
) {
  const requests: OpenListRequest[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const request: OpenListRequest = {
      url: req.url || '',
      body: Buffer.concat(chunks).toString(),
      headers: req.headers,
    }
    requests.push(request)
    const reply = respond(request)
    res.statusCode = reply.status ?? 200
    res.setHeader('content-type', reply.type ?? 'application/json')
    res.end(reply.body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    requests,
    baseUrl,
    provider: (config: Partial<OpenListStorageConfig> = {}) =>
      new OpenListStorageProvider({
        provider: 'openlist',
        baseUrl,
        rootPath: '/photos',
        token: 'fixture-token',
        ...config,
      }),
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test('OpenList reports refused and failed operations instead of success or absence', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chronoframe-openlist-'))
  const source = path.join(directory, 'upload.bin')
  await writeFile(source, 'fixture-image')
  let upload = openListJson({ code: 500, message: 'quota exceeded' })
  let remove = openListJson({ code: 403, message: 'permission denied' })
  let meta: OpenListReply
  let raw: OpenListReply = { status: 503, body: 'upstream unavailable' }
  const server = await mockOpenList((request) => {
    if (request.url === '/api/fs/put') return upload
    if (request.url === '/api/fs/get') return meta
    if (request.url === '/raw') return raw
    if (request.url === '/api/fs/remove') return remove
    return { status: 404, body: '' }
  })
  // The driver link points back at this server, on a route without the token.
  const stored = (): OpenListReply =>
    openListJson({
      code: 200,
      data: { name: 'a.jpg', size: 13, raw_url: `${server.baseUrl}/raw` },
    })
  meta = stored()
  try {
    const provider = server.provider()
    // OpenList announces a refused transfer inside a successful HTTP response.
    await assert.rejects(
      () =>
        provider.create('a.jpg', Buffer.from('fixture-image'), 'image/jpeg'),
      /OpenList upload failed for \/photos\/a\.jpg \(code 500\): quota exceeded/,
    )
    // An intermediary answering outside the API protocol is named by status and body.
    upload = {
      status: 554,
      type: 'text/html',
      body: '<html>\n  <body>Request rejected by WAF</body>\n</html>',
    }
    await assert.rejects(
      () => provider.createFromFile('a.jpg', source, 'image/jpeg'),
      /OpenList upload failed for \/photos\/a\.jpg \(HTTP 554\): <html> <body>Request rejected by WAF/,
    )
    const streamed = server.requests.at(-1)!
    assert.equal(streamed.body, 'fixture-image')
    assert.equal(streamed.headers['content-length'], '13')
    assert.equal(streamed.headers['content-type'], 'image/jpeg')
    assert.equal(
      streamed.headers['file-path'],
      encodeURIComponent('/photos/a.jpg'),
    )

    // A delete the server refused must not look like success.
    await assert.rejects(
      () => provider.delete('a.jpg'),
      /OpenList delete failed for \/photos\/a\.jpg \(code 403\): permission denied/,
    )
    remove = openListJson({
      code: 500,
      message: 'The specified bucket does not exist',
    })
    await assert.rejects(
      () => provider.delete('a.jpg'),
      /OpenList delete failed for \/photos\/a\.jpg \(code 500\): The specified bucket does not exist/,
    )
    for (const message of [
      'failed to remove: unlink /data/normal/a.jpg: permission denied',
      'failed to remove: unlink /data/file not found/a.jpg: permission denied',
    ]) {
      remove = openListJson({ code: 500, message })
      await assert.rejects(
        () => provider.delete('a.jpg'),
        /OpenList delete failed for \/photos\/a\.jpg \(code 500\): .*permission denied/,
      )
    }
    // A folder the token may not read is a failure, not an absent object.
    meta = openListJson({
      code: 403,
      message: 'password is incorrect or you have no permission',
    })
    await assert.rejects(
      () => provider.getFileMeta('a.jpg'),
      /OpenList metadata lookup failed for \/photos\/a\.jpg \(code 403\)/,
    )
    await assert.rejects(
      () => provider.get('a.jpg'),
      /OpenList metadata lookup failed/,
    )
    // Directories have no downloadable bytes; files missing or carrying unsafe
    // download links must fail instead of masquerading as absent.
    meta = openListJson({
      code: 200,
      data: { name: 'dir', is_dir: true, raw_url: '' },
    })
    assert.equal(await provider.get('dir'), null)
    meta = openListJson({
      code: 200,
      data: { name: 'a.jpg', is_dir: false, raw_url: '' },
    })
    await assert.rejects(
      () => provider.get('a.jpg'),
      /missing raw_url in metadata/,
    )
    meta = openListJson({
      code: 200,
      data: { name: 'a.jpg', is_dir: false, raw_url: '/p/photos/a.jpg' },
    })
    await assert.rejects(() => provider.get('a.jpg'), /invalid download URL/)
    meta = openListJson({
      code: 200,
      data: { name: 'a.jpg', is_dir: false, raw_url: 'data:text/plain,evil' },
    })
    await assert.rejects(
      () => provider.get('a.jpg'),
      /invalid download URL protocol/,
    )

    // The driver link can fail on its own, without the server credential.
    meta = stored()
    await assert.rejects(
      () => provider.get('a.jpg'),
      /OpenList download failed for \/photos\/a\.jpg \(HTTP 503\)/,
    )
    raw = { status: 404, body: '' }
    assert.equal(await provider.get('a.jpg'), null)
    // Anything that is not an API envelope, such as a proxy login page, is reported.
    meta = { type: 'text/html', body: '<html>Sign in</html>' }
    await assert.rejects(
      () => provider.getFileMeta('a.jpg'),
      /unexpected response: <html>Sign in<\/html>/,
    )

    for (const { url, headers } of server.requests)
      assert.equal(
        headers.authorization,
        url === '/raw' ? undefined : 'fixture-token',
        url,
      )
  } finally {
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('OpenList direct-upload probes carry escaped paths and back off only on missing routes', async () => {
  let reply = openListJson({
    code: 200,
    data: {
      upload_url: 'https://driver.example.com/upload/1',
      chunk_size: 5 * 1024 * 1024,
      method: 'put',
      headers: { 'x-id': '1' },
    },
  })
  const server = await mockOpenList(() => reply)
  const probes = () =>
    server.requests.map((request) => JSON.parse(request.body))
  try {
    const provider = server.provider()
    assert.deepEqual(
      await provider.prepareDirectUpload(
        'album 2026/我的 photo #1.jpg',
        42,
        'image/jpeg',
      ),
      {
        mode: 'range',
        partSize: 5 * 1024 * 1024,
        url: 'https://driver.example.com/upload/1',
        method: 'PUT',
        headers: { 'x-id': '1' },
      },
    )
    assert.equal(server.requests[0]?.headers.overwrite, 'true')
    // Unlike the other fs routes, this handler decodes the directory itself.
    assert.deepEqual(probes(), [
      {
        path: encodeURIComponent('/photos/album 2026'),
        file_name: '我的 photo #1.jpg',
        file_size: 42,
        content_type: 'image/jpeg',
        tool: 'HttpDirect',
      },
    ])
    // A media type the server would reject is left out, not sent to fail.
    reply = openListJson({
      code: 200,
      data: { upload_url: 'https://driver.example.com/upload/2' },
    })
    assert.deepEqual(await provider.prepareDirectUpload('b.jpg', 1, 'image'), {
      mode: 'single',
      url: 'https://driver.example.com/upload/2',
      method: 'PUT',
      headers: undefined,
    })
    assert.equal('content_type' in probes()[1]!, false)

    // Driver-level refusals must not poison later probes on the same provider.
    const cloudDrive = server.provider()
    for (const refusal of [
      { code: 500, message: 'not implement' },
      { code: 500, message: 'not support' },
      { code: 200, data: null },
      {
        code: 200,
        data: { upload_url: 'https://driver.example.com/u', method: 'DELETE' },
      },
    ]) {
      reply = openListJson(refusal)
      assert.equal(
        await cloudDrive.prepareDirectUpload('c.jpg', 1, 'image/jpeg'),
        null,
      )
    }
    reply = openListJson({
      code: 200,
      data: { upload_url: 'https://driver.example.com/upload/recovered' },
    })
    assert.deepEqual(
      await cloudDrive.prepareDirectUpload('d.jpg', 1, 'image/jpeg'),
      {
        mode: 'single',
        url: 'https://driver.example.com/upload/recovered',
        method: 'PUT',
        headers: undefined,
      },
    )
    const countBeforeOlder = server.requests.length
    // Servers that predate the route answer with an HTTP status instead and back off.
    reply = { status: 404, body: '' }
    const older = server.provider()
    assert.equal(
      await older.prepareDirectUpload('c.jpg', 1, 'image/jpeg'),
      null,
    )
    assert.equal(
      await older.prepareDirectUpload('d.jpg', 1, 'image/jpeg'),
      null,
    )
    assert.equal(server.requests.length, countBeforeOlder + 1)

    // Non-string header values are rejected cleanly.
    reply = openListJson({
      code: 200,
      data: {
        upload_url: 'https://driver.example.com/upload/3',
        headers: { 'x-id': 123 },
      },
    })
    await assert.rejects(
      () => server.provider().prepareDirectUpload('c.jpg', 1, 'image/jpeg'),
      /invalid upload headers/,
    )

    // Any other refusal is a real failure.
    reply = openListJson({ code: 403, message: 'permission denied' })
    await assert.rejects(
      () => server.provider().prepareDirectUpload('c.jpg', 1, 'image/jpeg'),
      /OpenList direct upload probe failed for \/photos\/c\.jpg \(code 403\): permission denied/,
    )
    // The browser must never receive the server credential.
    reply = openListJson({
      code: 200,
      data: {
        upload_url: 'https://driver.example.com/upload?token=fixture-token',
      },
    })
    await assert.rejects(
      () => server.provider().prepareDirectUpload('c.jpg', 1, 'image/jpeg'),
      /would expose the server credential/,
    )
  } finally {
    await server.close()
  }
})

test('OpenList lists nested directories, reports failures and stops at looping mounts', async () => {
  const tree: Record<
    string,
    Array<{ name: string; size?: number; is_dir?: boolean }>
  > = {
    '/photos': [
      { name: 'a.jpg', size: 3 },
      { name: '.', is_dir: true },
      { name: '..', is_dir: true },
      { name: '../escape', is_dir: true },
      { name: 'sub', is_dir: true },
    ],
    '/photos/sub': [{ name: 'b.webp', size: 5 }],
  }
  let scripted: OpenListReply | undefined
  const server = await mockOpenList((request) => {
    if (scripted) return scripted
    const { path } = JSON.parse(request.body) as { path: string }
    // "loop" is a mount that shows its own parent again.
    return openListJson({
      code: 200,
      data: { content: tree[path.replace(/\/loop/g, '')] ?? [] },
    })
  })
  try {
    const provider = server.provider()
    const listed = await provider.listAll()
    assert.deepEqual(
      listed.map((object) => object.key),
      ['photos/a.jpg', 'photos/sub/b.webp'],
    )
    assert.deepEqual(listed[0], { key: 'photos/a.jpg', size: 3 })
    assert.deepEqual(
      server.requests.map((request) => JSON.parse(request.body)),
      [
        { path: '/photos', password: '', per_page: 0 },
        { path: '/photos/sub', password: '', per_page: 0 },
      ],
    )
    assert.deepEqual(
      (await provider.listImages()).map((object) => object.key),
      ['photos/a.jpg', 'photos/sub/b.webp'],
    )

    // File names are escaped per segment, so spaces or "#" stay part of the path.
    assert.equal(
      provider.getPublicUrl('sub/我的 photo #1.jpg'),
      `${server.baseUrl}/d/photos/sub/%E6%88%91%E7%9A%84%20photo%20%231.jpg`,
    )
    assert.equal(
      server
        .provider({ cdnUrl: 'https://cdn.example.com/' })
        .getPublicUrl('a.jpg'),
      'https://cdn.example.com/photos/a.jpg',
    )
    assert.equal(
      server.provider({ baseUrl: '', cdnUrl: '' }).getPublicUrl('a.jpg'),
      '',
    )

    // Storage-level failures are errors; an absent root simply holds nothing.
    scripted = openListJson({
      code: 500,
      message: 'failed get storage: storage not found; rawPath: /photos',
    })
    await assert.rejects(
      () => server.provider().listAll(),
      /OpenList list failed for \/photos \(code 500\): failed get storage: storage not found/,
    )
    scripted = openListJson({
      code: 500,
      message: 'The specified bucket does not exist',
    })
    await assert.rejects(
      () => server.provider().listAll(),
      /OpenList list failed for \/photos \(code 500\): The specified bucket does not exist/,
    )
    for (const message of [
      'failed to list: open /data/normal: permission denied',
      'failed to list: open /data/file not found: permission denied',
    ]) {
      scripted = openListJson({ code: 500, message })
      await assert.rejects(
        () => server.provider().listAll(),
        /OpenList list failed for \/photos \(code 500\): .*permission denied/,
      )
    }
    scripted = openListJson({ code: 200 })
    await assert.rejects(
      () => server.provider().listAll(),
      /missing directory payload/,
    )
    scripted = openListJson({ code: 500, message: 'object not found' })
    assert.deepEqual(await server.provider().listAll(), [])

    // A mount loop grows the path forever; it ends as an error, not a hang.
    scripted = undefined
    tree['/photos'] = [
      { name: 'a.jpg', size: 3 },
      { name: 'sub', is_dir: true },
      { name: 'loop', is_dir: true },
    ]
    await assert.rejects(
      () => server.provider().listAll(),
      /OpenList list failed for .*: directory nesting exceeds 64 levels/,
    )
  } finally {
    await server.close()
  }
})

test(
  'S3 SDK operations and multipart size/ETag validation survive package extraction',
  { timeout: 20000 },
  async () => {
    const objects = new Map<string, Buffer>()
    const parts = new Map<number, Buffer>()
    const etag = '"fixture-etag"'
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks)
        const key = url.pathname.replace('/photos/', '')
        res.setHeader('content-type', 'application/xml')
        if (req.method === 'POST' && url.searchParams.has('uploads')) {
          parts.clear()
          res.end(
            '<InitiateMultipartUploadResult><Bucket>photos</Bucket><Key>large.jpg</Key><UploadId>fixture-upload</UploadId></InitiateMultipartUploadResult>',
          )
        } else if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
          parts.set(Number(url.searchParams.get('partNumber')), body)
          res.setHeader('etag', etag)
          res.end()
        } else if (req.method === 'GET' && url.searchParams.has('uploadId')) {
          res.end(
            `<ListPartsResult><IsTruncated>false</IsTruncated>${[...parts].map(([number, value]) => `<Part><PartNumber>${number}</PartNumber><ETag>&quot;fixture-etag&quot;</ETag><Size>${value.length}</Size></Part>`).join('')}</ListPartsResult>`,
          )
        } else if (req.method === 'POST' && url.searchParams.has('uploadId')) {
          objects.set(
            key,
            Buffer.concat(
              [...parts.entries()]
                .sort(([a], [b]) => a - b)
                .map(([, value]) => value),
            ),
          )
          res.end(
            '<CompleteMultipartUploadResult><Bucket>photos</Bucket><Key>large.jpg</Key><ETag>&quot;fixture-etag&quot;</ETag></CompleteMultipartUploadResult>',
          )
        } else if (req.method === 'GET' && url.pathname === '/photos/') {
          res.end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${[...objects].map(([name, value]) => `<Contents><Key>${name}</Key><Size>${value.length}</Size><ETag>&quot;fixture-etag&quot;</ETag></Contents>`).join('')}</ListBucketResult>`,
          )
        } else if (req.method === 'PUT') {
          objects.set(key, body)
          res.setHeader('etag', etag)
          res.end()
        } else if (req.method === 'DELETE') {
          objects.delete(key)
          res.statusCode = 204
          res.end()
        } else if (objects.has(key)) {
          const value = objects.get(key)!
          res.setHeader('content-length', value.length)
          res.setHeader('etag', etag)
          res.end(req.method === 'HEAD' ? undefined : value)
        } else {
          res.statusCode = 404
          res.end('<Error><Code>NoSuchKey</Code></Error>')
        }
      } catch {
        res.statusCode = 500
        res.end('Internal server error')
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const { port } = server.address() as { port: number }
      const provider = new S3StorageProvider({
        provider: 's3',
        bucket: 'photos',
        region: 'us-east-1',
        endpoint: `http://127.0.0.1:${port}`,
        accessKeyId: 'fixture-key',
        secretAccessKey: 'fixture-secret',
        forcePathStyle: true,
      })
      const image = Buffer.from('fixture-image')
      await provider.create('small.jpg', image, 'image/jpeg')
      assert.deepEqual(await provider.get('small.jpg'), image)
      assert.equal(
        (await provider.getFileMeta('small.jpg'))?.size,
        image.length,
      )
      assert.ok(
        (await provider.listAll()).some((object) => object.key === 'small.jpg'),
      )
      const prefixed = new S3StorageProvider({
        ...provider.config,
        prefix: '/library/',
      })
      const first = await prefixed.create('edit.jpg', image, 'image/jpeg')
      assert.equal(first.key, 'library/edit.jpg')
      const replacement = Buffer.from('updated-exif-fixture')
      assert.equal(
        (await prefixed.create(first.key, replacement, 'image/jpeg')).key,
        first.key,
      )
      assert.deepEqual(await prefixed.get(first.key), replacement)
      assert.equal(objects.has('library/library/edit.jpg'), false)
      const size = 8 * 1024 * 1024 + 5
      const plan = await provider.prepareDirectUpload(
        'large.jpg',
        size,
        'image/jpeg',
      )
      assert.equal(plan.mode, 'multipart')
      if (plan.mode !== 'multipart')
        throw new Error('Expected multipart upload')
      const uploadedParts = []
      for (const [index, url] of plan.partUrls.entries()) {
        const response = await fetch(url, {
          method: 'PUT',
          body: Buffer.alloc(
            Math.min(plan.partSize, size - index * plan.partSize),
            index + 1,
          ),
        })
        assert.equal(response.status, 200)
        uploadedParts.push({
          partNumber: index + 1,
          etag: response.headers.get('etag')!,
        })
      }
      await assert.rejects(
        plan.complete(
          uploadedParts.map((part) => ({ ...part, etag: 'wrong' })),
        ),
        /ETag mismatch/,
      )
      assert.equal(await provider.getFileMeta('large.jpg'), null)
      for (const invalidParts of [
        [],
        uploadedParts.slice(0, 1),
        [uploadedParts[0]!, uploadedParts[0]!],
        [...uploadedParts, uploadedParts[0]!],
        uploadedParts.map((part) => ({ ...part, partNumber: 0 })),
      ]) {
        await assert.rejects(plan.complete(invalidParts), /ETag mismatch/)
        assert.equal(await provider.getFileMeta('large.jpg'), null)
      }
      await plan.complete(uploadedParts)
      assert.equal((await provider.getFileMeta('large.jpg'))?.size, size)
      await provider.delete('small.jpg')
      assert.equal(await provider.get('small.jpg'), null)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
)

test('Local URL slash trimming handles long edge runs', () => {
  const slashes = '/'.repeat(100_000)
  const provider = new LocalStorageProvider({
    provider: 'local',
    basePath: '/tmp',
    prefix: `${slashes}photos${slashes}`,
    baseUrl: `https://media.example.com${slashes}`,
  })
  assert.equal(
    provider.getPublicUrl('pic.jpg'),
    'https://media.example.com/photos/pic.jpg',
  )
})

test('S3 public URL routing matches endpoint hostnames rather than URL substrings', () => {
  for (const [endpoint, expected] of [
    [
      'https://s3.us-east-1.amazonaws.com',
      'https://photos.s3.us-east-1.amazonaws.com/pic.jpg',
    ],
    [
      'https://oss-cn-hangzhou.aliyuncs.com',
      'https://photos.oss-cn-hangzhou.aliyuncs.com/pic.jpg',
    ],
    [
      'https://amazonaws.com.attacker.example',
      'https://amazonaws.com.attacker.example/photos/pic.jpg',
    ],
    [
      'https://aliyuncs.com.attacker.example',
      'https://aliyuncs.com.attacker.example/photos/pic.jpg',
    ],
    ['https://notamazonaws.com', 'https://notamazonaws.com/photos/pic.jpg'],
    [
      'https://storage.example/amazonaws.com',
      'https://storage.example/amazonaws.com/photos/pic.jpg',
    ],
    [
      'https://storage.example/aliyuncs.com',
      'https://storage.example/aliyuncs.com/photos/pic.jpg',
    ],
  ]) {
    const provider = new S3StorageProvider({
      provider: 's3',
      bucket: 'photos',
      region: 'us-east-1',
      endpoint,
      accessKeyId: 'fixture-key',
      secretAccessKey: 'fixture-secret',
    })
    assert.equal(provider.getPublicUrl('pic.jpg'), expected)
  }
})
