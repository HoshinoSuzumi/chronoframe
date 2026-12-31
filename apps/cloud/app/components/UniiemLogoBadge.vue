<script setup lang="ts">
const UNIIEM_MAIN_PATH =
  'M218.39188166079038 0 L81.36743795976531 376.4715649818976 A160.6 160.6 0 0 0 383.1967077561991 486.32843501810237 L524.8338354835488 97.18362483079872 A147.7 147.7 0 0 1 802.419035663706 198.21637516920126 L659.093517483846 592 M802.419035663706 198.21637516920126 C850.0328514531798 67.39849143355036 888.5871811419591 0 977.9845495630118 0 A147.7 147.7 0 0 1 1116.7771496530904 198.21637516920126 L973.4516314732305 592'

const UNIIEM_TIP_PATH =
  'M218.39188166079038 0 L81.36743795976531 376.4715649818976'

const CLIP_NAVY_SLIT = 'M-100 240 L350 -30 L350 -130 H1300 V800 H-100Z'
const CLIP_BLUE_SLIT = 'M-100 223 L350 -47 V-140 H-100Z'
const CLIP_BLUE_COMPACT = 'M-100 240 L350 -30 V-140 H-100Z'

const BADGE_SIZE_CLASSES = {
  sm: 'size-8 rounded-lg',
  md: 'size-9 rounded-lg',
  lg: 'size-10 rounded-xl',
} as const

const props = withDefaults(
  defineProps<{
    size?: keyof typeof BADGE_SIZE_CLASSES
    surface?: 'dark' | 'light'
  }>(),
  {
    size: 'lg',
    surface: 'dark',
  },
)

const id = useId()
const navyClipId = `${id}-navy`
const blueClipId = `${id}-blue`

const isDark = computed(() => props.surface === 'dark')
const compact = computed(() => props.size !== 'lg')
const sizeClass = computed(() => BADGE_SIZE_CLASSES[props.size])
const mainStroke = computed(() =>
  isDark.value ? 'stroke-white' : 'stroke-[#101C35]',
)
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center justify-center overflow-hidden"
    :class="[
      sizeClass,
      isDark
        ? 'bg-[#101C35] ring-1 ring-inset ring-black/10 dark:ring-white/15'
        : 'bg-white ring-1 ring-inset ring-border shadow-2xs',
    ]"
    aria-hidden="true"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 1024 1024"
      class="size-full"
    >
      <g
        transform="translate(512 512) scale(0.6734569983136593) translate(-598.68 -296)"
      >
        <defs>
          <clipPath
            v-if="!compact"
            :id="navyClipId"
          >
            <path :d="CLIP_NAVY_SLIT" />
          </clipPath>
          <clipPath :id="blueClipId">
            <path :d="compact ? CLIP_BLUE_COMPACT : CLIP_BLUE_SLIT" />
          </clipPath>
        </defs>
        <g
          fill="none"
          stroke-width="132"
          stroke-linecap="round"
        >
          <path
            :clip-path="compact ? undefined : `url(#${navyClipId})`"
            :class="mainStroke"
            :d="UNIIEM_MAIN_PATH"
          />
          <path
            :clip-path="`url(#${blueClipId})`"
            class="stroke-[#00C4FF]"
            :d="UNIIEM_TIP_PATH"
          />
        </g>
      </g>
    </svg>
  </span>
</template>
