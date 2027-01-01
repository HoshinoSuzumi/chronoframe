import type { Photo } from '@chronoframe/contracts/resources'

type DownloadPhoto = Pick<
  Photo,
  | 'id'
  | 'title'
  | 'originalUrl'
  | 'downloadUrl'
  | 'fileName'
  | 'storageKey'
  | 'isLivePhoto'
  | 'livePhotoVideoUrl'
  | 'livePhotoVideoKey'
>

const imageTypes = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/avif', 'avif'],
  ['image/heic', 'heic'],
  ['image/heif', 'heif'],
  ['image/jxl', 'jxl'],
  ['image/bmp', 'bmp'],
  ['image/tiff', 'tiff'],
])
const videoTypes = new Map([
  ['video/quicktime', 'mov'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
])

function extension(source: string | null | undefined, pattern: RegExp) {
  return source?.split(/[?#]/, 1)[0]?.match(pattern)?.[1]?.toLowerCase()
}

export function photoDownloadFiles(photo: DownloadPhoto) {
  const source = photo.downloadUrl || photo.originalUrl
  if (!source) return []

  const name = photo.title || `photo-${photo.id}`
  const imagePattern = /\.(jpe?g|png|webp|gif|avif|heic|heif|jxl|bmp|tiff?)$/i
  const files = [
    {
      url: source,
      filename(mime: string) {
        const suffix =
          imageTypes.get(mime.split(';')[0]!.trim().toLowerCase()) ||
          extension(source, imagePattern) ||
          extension(photo.fileName, imagePattern) ||
          extension(photo.storageKey, imagePattern) ||
          'jpg'
        return `${name}.${suffix}`
      },
    },
  ]
  const video = photo.livePhotoVideoUrl
  if (photo.isLivePhoto && video) {
    const videoPattern = /\.(mov|mp4|webm|m4v)$/i
    files.push({
      url: video,
      filename(mime: string) {
        const suffix =
          videoTypes.get(mime.split(';')[0]!.trim().toLowerCase()) ||
          extension(video, videoPattern) ||
          extension(photo.livePhotoVideoKey, videoPattern) ||
          'mov'
        return `${name}.${suffix}`
      },
    })
  }
  return files
}

export function planPhotoDownloads(photos: DownloadPhoto[]) {
  const nextIndex = new Map<string, number>()
  // Keep a stable stem with room for a ten-digit counter and a file extension.
  const buffer = new Uint8Array(255 - ' (4294967295).heic'.length)
  const encoder = new TextEncoder()
  return photos.flatMap((photo) => {
    const sanitized =
      (photo.title || `photo-${photo.id}`)
        .normalize()
        .replace(/[\\/:*?"<>|]|\p{Cc}/gu, '_')
        .trim()
        .replace(/[. ]+$/, '') || 'photo'
    const { read } = encoder.encodeInto(sanitized, buffer)
    const base = sanitized.slice(0, read)
    const key = base.toLowerCase()
    let title = base
    let index = nextIndex.get(key)
    if (index !== undefined) {
      do {
        title = `${base} (${index++})`
      } while (nextIndex.has(title.toLowerCase()))
      nextIndex.set(key, index)
    }
    nextIndex.set(title.toLowerCase(), 2)
    return photoDownloadFiles({ ...photo, title })
  })
}

type DownloadFile = ReturnType<typeof photoDownloadFiles>[number]

async function fetchFile(file: DownloadFile) {
  const response = await fetch(file.url)
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  // Finish reading this file before writing its ZIP header so a broken
  // network stream can be skipped without corrupting the rest of the archive.
  const input = await response.blob()
  if (!input.size) throw new Error('Empty download')
  return { name: file.filename(input.type), input }
}

function saveBlob(blob: Blob, name: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function downloadPhotoFiles(
  files: DownloadFile[],
  progress: (count: number) => void,
) {
  if (files.length === 1) {
    const file = await fetchFile(files[0]!)
    saveBlob(file.input, file.name)
    return 1
  }

  const filename = `ChronoFrame-${new Date().toISOString().slice(0, 10)}.zip`
  const browser: Window & {
    showSaveFilePicker?: (options: {
      suggestedName: string
    }) => Promise<FileSystemFileHandle>
  } = window
  const handle = await browser.showSaveFilePicker?.({ suggestedName: filename })
  const { makeZip } = await import('client-zip')
  let completed = 0
  async function* entries() {
    for (const [index, file] of files.entries()) {
      progress(index + 1)
      let entry
      try {
        entry = await fetchFile(file)
      } catch (error) {
        console.error('Failed to fetch photo or video:', error)
        continue
      }
      yield entry
      completed++
    }
    if (!completed) throw new Error('No downloadable files')
  }
  if (handle) {
    const writable = await handle.createWritable()
    await makeZip(entries()).pipeTo(writable)
  } else {
    const archive = await new Response(makeZip(entries())).blob()
    saveBlob(archive, filename)
  }
  return completed
}
