import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { it } from 'vitest'

it.skipIf(process.platform !== 'darwin')('anchors Mate and caps the panel on the companion display', () => {
  const input = ['Sources/Mate/PanelLayout.swift', 'Tests/PanelLayout.swift']
    .map(path => readFileSync(`desktop/mate/${path}`, 'utf8')).join('\n')
  execFileSync('swift', ['-'], { input })
}, 30000)
