/**
 * Deterministic masonry column distribution.
 *
 * Items are assigned greedily to the currently shortest column using a
 * caller-provided height estimate, so the layout needs no DOM measurement
 * and is identical on every render for the same inputs. This replaces the
 * previous library's DOM-measured balancing, which never ran on two-column
 * (mobile) layouts: it distributed items round-robin for SSR and skipped
 * its redraw when the client column count matched the SSR count, leaving
 * column heights severely unbalanced.
 *
 * Callers currently render the wall inside ClientOnly, so no masonry HTML
 * is server-rendered; `ssrColumns` is the first-frame column count used
 * until the container width is measured (2, matching mobile layouts, so
 * phones see the balanced layout immediately with no shift). If a caller
 * ever server-renders the wall, the server and first client frame must use
 * the same column count and height offsets or hydration will mismatch.
 */

export interface MasonryPhotoDimensions {
  /** Width / height, as stored on photo records. */
  aspectRatio?: number | null
  width?: number | null
  height?: number | null
}

/**
 * Width / height aspect ratio for a photo, shared by the masonry height
 * estimator and the photo item renderer so both resolve missing or
 * malformed dimensions the same way: stored aspectRatio first, then
 * width / height, then a 1.2 fallback.
 */
export function resolvePhotoAspectRatio(photo: MasonryPhotoDimensions): number {
  if (
    photo.aspectRatio &&
    Number.isFinite(photo.aspectRatio) &&
    photo.aspectRatio > 0
  ) {
    return photo.aspectRatio
  }
  if (
    photo.width &&
    photo.height &&
    Number.isFinite(photo.width) &&
    Number.isFinite(photo.height) &&
    photo.width > 0 &&
    photo.height > 0
  ) {
    return photo.width / photo.height
  }
  return 1.2
}

/**
 * Rendered height of a photo in units of the column width
 * (a square photo is 1, a 4:3 landscape photo is 0.75).
 */
export function photoHeightUnits(photo: MasonryPhotoDimensions): number {
  return 1 / resolvePhotoAspectRatio(photo)
}

export interface MasonryDistribution<T> {
  columns: T[][]
  /** Total estimated height per column, in the same unit as `heightOf`. */
  heights: number[]
}

export interface DistributeMasonryOptions {
  /**
   * Height already occupied at the top of each column (e.g. an embedded
   * header in the first column), in the same unit as `heightOf`.
   * Missing entries count as 0.
   */
  initialHeights?: readonly number[]
  /** Vertical gap between items, in the same unit as `heightOf`. */
  gap?: number
}

/**
 * Assign each item, in order, to the currently shortest column.
 * Ties resolve to the leftmost column, so the result is deterministic and
 * prefix-stable: appending items never moves already-placed ones.
 */
export function distributeMasonryColumns<T>(
  items: readonly T[],
  columnCount: number,
  heightOf: (item: T) => number,
  options: DistributeMasonryOptions = {},
): MasonryDistribution<T> {
  const count = Math.max(1, Math.floor(columnCount) || 1)
  const gap = options.gap ?? 0
  const columns: T[][] = Array.from({ length: count }, () => [])
  const heights = Array.from({ length: count }, (_, index) => {
    const initial = options.initialHeights?.[index]
    return initial && Number.isFinite(initial) && initial > 0 ? initial : 0
  })

  for (const item of items) {
    let target = 0
    for (let index = 1; index < count; index++) {
      if (heights[index]! < heights[target]!) {
        target = index
      }
    }
    const estimated = heightOf(item)
    const height =
      Number.isFinite(estimated) && estimated > 0 ? estimated : 1 / 1.2
    heights[target] =
      heights[target]! + (columns[target]!.length > 0 ? gap : 0) + height
    columns[target]!.push(item)
  }

  return { columns, heights }
}

/**
 * How many columns of `columnWidth` fit in `containerWidth`, bounded by
 * `minColumns`/`maxColumns`. Matches the previous library's counting so
 * breakpoints do not change.
 */
export function masonryColumnCount(
  containerWidth: number,
  columnWidth: number,
  gap: number,
  minColumns = 1,
  maxColumns?: number,
): number {
  if (
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    columnWidth <= 0
  ) {
    return Math.max(1, minColumns)
  }
  const fitting = Math.floor((containerWidth + gap) / (columnWidth + gap))
  const bounded = Math.max(minColumns, fitting)
  return Math.max(1, maxColumns ? Math.min(bounded, maxColumns) : bounded)
}
