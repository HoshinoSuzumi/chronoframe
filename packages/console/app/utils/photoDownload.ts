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
