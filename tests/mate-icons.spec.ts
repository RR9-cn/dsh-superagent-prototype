import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
// @ts-expect-error The generator is a plain ESM script without type declarations.
import { readIcons, renderIcons } from '../scripts/generate-mate-icons.mjs'

it('keeps the desktop icons generated from the prototype ICONS', () => {
  const icons = readIcons()
  expect(icons).toHaveLength(30)
  expect(icons.find((icon: { id: string }) => icon.id === 'dropped')).toMatchObject({ dash: [2, 2.2] })
  expect(readFileSync('desktop/mate/Sources/Mate/Icons.swift', 'utf8')).toBe(renderIcons(icons))
})
