import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyBulkTagChange,
  countPhotoTags,
} from '../packages/console/app/utils/bulkPhotoTags.ts'

test('adds tags without case-insensitive duplicates', () => {
  assert.deepEqual(
    applyBulkTagChange(['Sea'], { add: ['sea', ' dune ', 'Dune'], remove: [] }),
    ['Sea', 'dune'],
  )
})

test('removes tags case-insensitively', () => {
  assert.deepEqual(
    applyBulkTagChange(['Sea', 'Dune'], { add: [], remove: ['sea'] }),
    ['Dune'],
  )
})

test('returns null when nothing changes', () => {
  assert.equal(
    applyBulkTagChange(['Sea'], { add: ['SEA'], remove: ['absent'] }),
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
