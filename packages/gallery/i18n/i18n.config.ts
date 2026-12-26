import i18nOptions from './i18n.options'

// Arabic has six plural forms, and the number picks one of them. The default rule
// in @intlify/core-base only looks at the first three, so any count above two
// would read as the "two" form. These indices match the order of the forms in
// locales/ar.json: zero, one, two, few, many, other.
const arabicPluralRule = (choice: number, choicesLength: number) => {
  const count = Math.abs(choice)
  let form = 5
  if (count === 0) form = 0
  else if (count === 1) form = 1
  else if (count === 2) form = 2
  else if (count % 100 >= 3 && count % 100 <= 10) form = 3
  else if (count % 100 >= 11 && count % 100 <= 99) form = 4
  return Math.min(form, choicesLength - 1)
}

export default defineI18nConfig(() => {
  return {
    fallbackLocale: i18nOptions.fallbackLocale,
    pluralRules: {
      ar: arabicPluralRule,
    },
  }
})
