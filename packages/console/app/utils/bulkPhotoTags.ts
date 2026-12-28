export const MAX_PHOTO_TAG_LENGTH = 128

const tagKey = (tag: string) => tag.trim().toLowerCase()

/** Distinct tags across photos, with the number of photos carrying each one. */
export function countPhotoTags(
  photos: readonly { tags?: readonly string[] | null }[],
): { tag: string; count: number }[] {
  const counts = new Map<string, { tag: string; count: number }>()
  for (const photo of photos) {
    const seen = new Set<string>()
    for (const tag of photo.tags ?? []) {
      const key = tagKey(tag)
      if (!key || seen.has(key)) continue
      seen.add(key)
      const entry = counts.get(key)
      if (entry) entry.count++
      else counts.set(key, { tag: tag.trim(), count: 1 })
    }
  }
  return [...counts.values()].sort((a, b) => a.tag.localeCompare(b.tag))
}
