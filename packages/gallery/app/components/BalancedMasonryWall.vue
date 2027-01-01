<script setup lang="ts" generic="T">
import {
  distributeMasonryColumns,
  masonryColumnCount,
  photoHeightUnits,
  type MasonryPhotoDimensions,
} from '#gallery/utils/masonryColumns'

interface Props {
  items: T[]
  columnWidth?: number
  gap?: number
  minColumns?: number
  maxColumns?: number
  /**
   * First-frame column count before the container width is measured.
   * Callers render inside ClientOnly, so this is not server output.
   */
  ssrColumns?: number
  /**
   * Estimated height of an item in column-width units. Defaults to the
   * photo aspect ratio (`item.photo` for wrapped items, otherwise the item
   * itself).
   */
  heightOf?: (item: T) => number
  /**
   * Height already occupied at the top of each column, in column-width
   * units (e.g. an embedded header above the first column).
   */
  columnHeightOffsets?: readonly number[]
  keyMapper?: (
    item: T,
    column: number,
    row: number,
    index: number,
  ) => string | number
}

const props = withDefaults(defineProps<Props>(), {
  columnWidth: 280,
  gap: 4,
  minColumns: 1,
  maxColumns: undefined,
  ssrColumns: 2,
  heightOf: undefined,
  columnHeightOffsets: undefined,
  keyMapper: undefined,
})

defineSlots<{
  default: (props: {
    item: T
    column: number
    columnCount: number
    row: number
    index: number
  }) => unknown
}>()

const wallRef = ref<HTMLElement>()
const containerWidth = ref(0)

useResizeObserver(wallRef, (entries) => {
  containerWidth.value = entries[0]?.contentRect.width ?? 0
})

const columnCount = computed(() => {
  if (containerWidth.value <= 0) {
    const ssr = Math.max(props.minColumns, props.ssrColumns)
    return props.maxColumns ? Math.min(ssr, props.maxColumns) : ssr
  }
  return masonryColumnCount(
    containerWidth.value,
    props.columnWidth,
    props.gap,
    props.minColumns,
    props.maxColumns,
  )
})

function defaultHeightOf(item: T): number {
  const candidate = item as {
    photo?: MasonryPhotoDimensions
  } & MasonryPhotoDimensions
  return photoHeightUnits(candidate.photo ?? candidate)
}

const columns = computed(() => {
  const count = columnCount.value
  const actualColumnWidth =
    containerWidth.value > 0
      ? (containerWidth.value - props.gap * (count - 1)) / count
      : props.columnWidth
  const indexed = props.items.map((item, index) => ({ item, index }))
  return distributeMasonryColumns(
    indexed,
    count,
    ({ item }) => (props.heightOf ?? defaultHeightOf)(item),
    {
      initialHeights: props.columnHeightOffsets,
      gap: actualColumnWidth > 0 ? props.gap / actualColumnWidth : 0,
    },
  ).columns
})
</script>

<template>
  <div
    ref="wallRef"
    class="masonry-wall"
    :style="{ display: 'flex', gap: `${gap}px` }"
  >
    <div
      v-for="(column, columnIndex) in columns"
      :key="columnIndex"
      class="masonry-column"
      :data-index="columnIndex"
      :style="{
        display: 'flex',
        flexBasis: `${columnWidth}px`,
        flexDirection: 'column',
        flexGrow: 1,
        gap: `${gap}px`,
        height: 'max-content',
        minWidth: 0,
      }"
    >
      <div
        v-for="({ item, index }, row) in column"
        :key="keyMapper?.(item, columnIndex, row, index) ?? index"
        class="masonry-item"
      >
        <slot
          :item="item"
          :column="columnIndex"
          :column-count="columns.length"
          :row="row"
          :index="index"
        />
      </div>
    </div>
  </div>
</template>
