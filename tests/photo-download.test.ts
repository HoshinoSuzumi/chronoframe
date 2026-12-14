import assert from 'node:assert/strict'
import test from 'node:test'
import {
  photoDownloadFiles,
  planPhotoDownloads,
} from '../packages/console/app/utils/photoDownload.ts'

function photoDownloadName(
  photo: Parameters<typeof photoDownloadFiles>[0],
  mime: string,
) {
  return photoDownloadFiles(photo)[0]?.filename(mime)
}

const photo = {
  isLivePhoto: 0,
  livePhotoVideoUrl: null,
  id: 'IMG_9738',
  title: 'IMG 9738',
  originalUrl: '/image/__photo__/IMG_9738/original',
}

test('archives use original HEIC URLs and keep duplicate Live Photo pairs together', () => {
  const live = {
    ...photo,
    title: '旅行/日落',
    originalUrl: '/storage/IMG_9738.jpeg',
    downloadUrl: '/image/__photo__/IMG_9738/source',
    storageKey: 'IMG_9738.HEIC',
    isLivePhoto: 1,
    livePhotoVideoUrl: '/image/__photo__/IMG_9738/live',
  }
  const files = planPhotoDownloads([live, { ...live, id: 'duplicate' }])
  assert.equal(files[0]?.url, live.downloadUrl)
  assert.deepEqual(
    files.map((file) => file.filename('application/octet-stream')),
    [
      '旅行_日落.heic',
      '旅行_日落.mov',
      '旅行_日落 (2).heic',
      '旅行_日落 (2).mov',
    ],
  )
})

test('protected photo downloads use the response image type', () => {
  assert.equal(photoDownloadName(photo, 'image/jpeg'), 'IMG 9738.jpg')
  assert.equal(
    photoDownloadName({ ...photo, storageKey: 'a.heic' }, 'image/jpeg'),
    'IMG 9738.jpg',
  )
  assert.equal(
    photoDownloadName(
      { ...photo, downloadUrl: '/image/__photo__/IMG_9738/source' },
      'image/jxl',
    ),
    'IMG 9738.jxl',
  )
})

test('generic responses use only image suffixes from filenames or URL paths', () => {
  assert.equal(
    photoDownloadName(
      { ...photo, storageKey: 'album/a.PNG' },
      'application/octet-stream',
    ),
    'IMG 9738.png',
  )
  assert.equal(
    photoDownloadName(
      { ...photo, originalUrl: 'https://cdn.example/a.webp?sig=x.y#z' },
      '',
    ),
    'IMG 9738.webp',
  )
  assert.equal(
    photoDownloadName(
      {
        ...photo,
        title: null,
        originalUrl: 'https://cdn.example/original?x=.exe',
      },
      '',
    ),
    'photo-IMG_9738.jpg',
  )
})

test('only matched live photos add a same-name video after the original', () => {
  const live = {
    ...photo,
    isLivePhoto: 1,
    livePhotoVideoUrl: '/image/__photo__/IMG_9738/live',
    livePhotoVideoKey: 'album/a.MP4',
  }
  const files = photoDownloadFiles(live)
  assert.deepEqual(
    files.map((file) => file.url),
    [photo.originalUrl, live.livePhotoVideoUrl],
  )
  assert.equal(files[0]?.filename('image/heic'), 'IMG 9738.heic')
  assert.equal(files[1]?.filename('video/quicktime'), 'IMG 9738.mov')
  assert.equal(files[1]?.filename('video/mp4'), 'IMG 9738.mp4')
  assert.equal(files[1]?.filename('application/octet-stream'), 'IMG 9738.mp4')
  assert.equal(photoDownloadFiles({ ...live, isLivePhoto: 0 }).length, 1)
  assert.equal(
    photoDownloadFiles({ ...live, livePhotoVideoUrl: null }).length,
    1,
  )
})
