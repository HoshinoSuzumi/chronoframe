import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPhotoTagChanges } from '../packages/core/src/mutations.ts'
import { countPhotoTags } from '../packages/console/app/utils/bulkPhotoTags.ts'

test('adds tags without case-insensitive duplicates', () => {
  assert.deepEqual(
    applyPhotoTagChanges(['Sea'], {
      add: ['sea', ' dune ', 'Dune'],
      remove: [],
    }),
    ['Sea', 'dune'],
  )
})

test('removes tags case-insensitively', () => {
  assert.deepEqual(
    applyPhotoTagChanges(['Sea', 'Dune'], { add: [], remove: ['sea'] }),
    ['Dune'],
  )
})

test('returns null when nothing changes', () => {
  assert.equal(
    applyPhotoTagChanges(['Sea'], { add: ['SEA'], remove: ['absent'] }),
    null,
  )
})

test('counts each tag once per photo', () => {
  assert.deepEqual(
    countPhotoTags([
      { tags: ['Sea', 'sea'] },
      { tags: ['SEA', 'Dune'] },
      { tags: null },
    ]),
    [
      { tag: 'Dune', count: 1 },
      { tag: 'Sea', count: 2 },
    ],
  )
})

test('removing and re-adding the same tag is unchanged', () => {
  assert.equal(
    applyPhotoTagChanges(['Sea'], { add: ['Sea'], remove: ['Sea'] }),
    null,
  )
})
