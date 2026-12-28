export const MAX_PHOTO_TAGS = 64
export const MAX_PHOTO_TAG_LENGTH = 128

export interface BulkTagChange {
  add: readonly string[]
  remove: readonly string[]
}

const tagKey = (tag: string) => tag.trim().toLowerCase()

/**
 * Apply a bulk edit to one photo's tags. Matching is case-insensitive, like the
 * server normalization. Returns null when the photo does not need an update.
 */
export function applyBulkTagChange(
  current: readonly string[],
  { add, remove }: BulkTagChange,
): string[] | null {
  const removeKeys = new Set(remove.map(tagKey))
  const next = current.filter((tag) => !removeKeys.has(tagKey(tag)))
  let changed = next.length !== current.length
  const present = new Set(next.map(tagKey))

  for (const raw of add) {
    const tag = raw.trim()
    if (!tag || present.has(tagKey(tag))) continue
    present.add(tagKey(tag))
    next.push(tag)
    changed = true
  }

  return changed ? next : null
}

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
