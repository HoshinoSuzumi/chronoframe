import assert from 'node:assert/strict'
import test from 'node:test'
import {
  distributeMasonryColumns,
  masonryColumnCount,
  photoHeightUnits,
  resolvePhotoAspectRatio,
} from './masonryColumns.ts'

const byAspectRatio = (aspectRatio: number) => photoHeightUnits({ aspectRatio })

test('balances the reported album instead of round-robin distribution', () => {
  // Aspect ratios (width / height) of a real 16-photo album that rendered
  // with a large blank area under the right column on mobile.
  const aspectRatios = [
    1.7778, 1.7778, 1.7778, 0.7508, 0.7508, 0.75, 1.3333, 1.3333, 1.332, 1.3333,
    0.75, 1.3333, 1.3333, 1.3333, 3.5789, 1.3333,
  ]
  const roundRobin = [0, 0]
  aspectRatios.forEach((aspectRatio, index) => {
    roundRobin[index % 2]! += byAspectRatio(aspectRatio)
  })

  const { columns, heights } = distributeMasonryColumns(
    aspectRatios,
    2,
    byAspectRatio,
  )

  assert.equal(columns.flat().length, aspectRatios.length)
  const imbalance = Math.abs(heights[0]! - heights[1]!)
  assert.ok(
    imbalance < Math.abs(roundRobin[0]! - roundRobin[1]!),
    `expected greedy imbalance ${imbalance} to beat round-robin`,
  )
  // Within one landscape photo's height (0.75 column-width units).
  assert.ok(imbalance < 0.75, `imbalance ${imbalance} is still too large`)
})

test('keeps in-column order and is prefix-stable when appending', () => {
  const items = [1.3, 0.6, 0.6, 1.3, 0.75, 0.75, 1.3].map((height, id) => ({
    id,
    height,
  }))
  const first = distributeMasonryColumns(items.slice(0, 4), 2, (i) => i.height)
  const full = distributeMasonryColumns(items, 2, (i) => i.height)

  for (let column = 0; column < 2; column++) {
    assert.deepEqual(
      full.columns[column]!.slice(0, first.columns[column]!.length),
      first.columns[column],
    )
    const ids = full.columns[column]!.map((item) => item.id)
    assert.deepEqual(
      ids,
      [...ids].sort((a, b) => a - b),
    )
  }
})

test('resolves ties to the leftmost column deterministically', () => {
  const { columns } = distributeMasonryColumns([1, 1, 1, 1], 2, (h) => h)
  assert.deepEqual(columns, [
    [1, 1],
    [1, 1],
  ])
  const again = distributeMasonryColumns([0.5, 0.5, 0.5], 3, (h) => h)
  assert.deepEqual(again.columns, [[0.5], [0.5], [0.5]])
})

test('honours initial column heights such as an embedded header', () => {
  const { columns, heights } = distributeMasonryColumns(
    [0.75, 0.75, 0.75],
    2,
    (h) => h,
    { initialHeights: [1.5] },
  )
  // First column is occupied by the header, so items fill the second first.
  assert.deepEqual(columns, [[0.75], [0.75, 0.75]])
  assert.deepEqual(heights, [2.25, 1.5])
})

test('handles empty lists, a single column and invalid counts', () => {
  assert.deepEqual(distributeMasonryColumns([], 2, byAspectRatio), {
    columns: [[], []],
    heights: [0, 0],
  })
  assert.deepEqual(distributeMasonryColumns([1, 2], 1, (h) => h).columns, [
    [1, 2],
  ])
  assert.equal(distributeMasonryColumns([1], 0, (h) => h).columns.length, 1)
})

test('falls back for missing or invalid dimensions', () => {
  assert.equal(photoHeightUnits({ aspectRatio: 4 / 3 }), 0.75)
  assert.equal(photoHeightUnits({ width: 4000, height: 3000 }), 0.75)
  // Estimation and rendering share this resolver, including when the
  // stored aspectRatio is null but dimensions are present.
  assert.equal(
    resolvePhotoAspectRatio({ aspectRatio: null, width: 4000, height: 3000 }),
    4 / 3,
  )
  assert.equal(
    photoHeightUnits({ aspectRatio: null, width: 4000, height: 3000 }),
    0.75,
  )
  assert.equal(photoHeightUnits({ aspectRatio: null }), 1 / 1.2)
  assert.equal(photoHeightUnits({ aspectRatio: 0 }), 1 / 1.2)
  assert.equal(photoHeightUnits({ width: 0, height: 0 }), 1 / 1.2)
  assert.equal(photoHeightUnits({}), 1 / 1.2)

  const { heights } = distributeMasonryColumns([Number.NaN, -1], 2, (h) => h)
  assert.deepEqual(heights, [1 / 1.2, 1 / 1.2])
})

test('counts columns like the previous library', () => {
  // 280px columns, 4px gap.
  assert.equal(masonryColumnCount(390, 280, 4, 2, 2), 2)
  assert.equal(masonryColumnCount(390, 280, 4, 2, 8), 2)
  assert.equal(masonryColumnCount(1200, 280, 4, 2, 8), 4)
  assert.equal(masonryColumnCount(2560, 280, 4, 2, 8), 8)
  assert.equal(masonryColumnCount(0, 280, 4, 2, 8), 2)
})
