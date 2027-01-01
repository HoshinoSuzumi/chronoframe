<script setup lang="ts">
const UNIIEM_MAIN_PATH =
  'M218.39188166079038 0 L81.36743795976531 376.4715649818976 A160.6 160.6 0 0 0 383.1967077561991 486.32843501810237 L524.8338354835488 97.18362483079872 A147.7 147.7 0 0 1 802.419035663706 198.21637516920126 L659.093517483846 592 M802.419035663706 198.21637516920126 C850.0328514531798 67.39849143355036 888.5871811419591 0 977.9845495630118 0 A147.7 147.7 0 0 1 1116.7771496530904 198.21637516920126 L973.4516314732305 592'

const UNIIEM_TIP_PATH =
  'M218.39188166079038 0 L81.36743795976531 376.4715649818976'

const CLIP_NAVY_SLIT = 'M-100 240 L350 -30 L350 -130 H1300 V800 H-100Z'
const CLIP_BLUE_SLIT = 'M-100 223 L350 -47 V-140 H-100Z'
const CLIP_BLUE_COMPACT = 'M-100 240 L350 -30 V-140 H-100Z'

const ASPECT_RATIO = 1186 / 724

export type UniiemLogoVariant =
  | 'auto'
  | 'primary'
  | 'reverse'
  | 'inverted'
  | 'current'

const props = withDefaults(
  defineProps<{
    height?: number
    variant?: UniiemLogoVariant
    compact?: boolean
  }>(),
  {
    height: 16,
    variant: 'auto',
    compact: undefined,
  },
)

const id = useId()
const navyClipId = `${id}-navy`
const blueClipId = `${id}-blue`

const width = computed(
  () => Math.round(props.height * ASPECT_RATIO * 100) / 100,
)
const resolvedCompact = computed(() => props.compact ?? props.height <= 22)

const stroke = computed(() => {
  switch (props.variant) {
    case 'primary':
      return {
        main: 'stroke-[#101C35]',
        tip: 'stroke-[#00C4FF]',
        monochrome: false,
      }
    case 'reverse':
      return {
        main: 'stroke-white',
        tip: 'stroke-[#00C4FF]',
        monochrome: false,
      }
    case 'inverted':
      return {
        main: 'stroke-white dark:stroke-[#101C35]',
        tip: 'stroke-[#00C4FF]',
        monochrome: false,
      }
    case 'current':
      return {
        main: 'stroke-current',
        tip: 'stroke-current',
        monochrome: true,
      }
    case 'auto':
    default:
      return {
        main: 'stroke-[#101C35] dark:stroke-white',
        tip: 'stroke-[#00C4FF]',
        monochrome: false,
      }
  }
})

const omitSlit = computed(
  () => resolvedCompact.value && !stroke.value.monochrome,
)
</script>

<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    :width="width"
    :height="height"
    viewBox="0 0 1186 724"
    :style="{ width: `${width}px`, height: `${height}px` }"
    class="shrink-0"
    aria-hidden="true"
  >
    <g transform="translate(593 362) translate(-598.68 -296)">
      <defs>
        <clipPath
          v-if="!omitSlit"
          :id="navyClipId"
        >
          <path :d="CLIP_NAVY_SLIT" />
        </clipPath>
        <clipPath :id="blueClipId">
          <path :d="omitSlit ? CLIP_BLUE_COMPACT : CLIP_BLUE_SLIT" />
        </clipPath>
      </defs>
      <g
        fill="none"
        stroke-width="132"
        stroke-linecap="round"
      >
        <path
          :clip-path="omitSlit ? undefined : `url(#${navyClipId})`"
          :class="stroke.main"
          :d="UNIIEM_MAIN_PATH"
        />
        <path
          :clip-path="`url(#${blueClipId})`"
          :class="stroke.tip"
          :d="UNIIEM_TIP_PATH"
        />
      </g>
    </g>
  </svg>
</template>
