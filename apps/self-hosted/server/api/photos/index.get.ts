import { useResourceReader } from '../../utils/resource-reader'
import { heifContentType } from '../../utils/local-media'

export default eventHandler(async (event) => {
  const session = await requireUserSession(event)
  const photos = await useResourceReader().listPhotos({ admin: true })
  if (session.user.isAdmin) {
    for (const photo of photos) {
      if (heifContentType(photo.storageKey)) {
        photo.downloadUrl = `/image/__photo__/${encodeURIComponent(photo.id)}/source`
      }
    }
  }
  return photos
})
