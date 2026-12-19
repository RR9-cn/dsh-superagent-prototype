import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { it } from 'vitest'

it.skipIf(process.platform !== 'darwin')('anchors Mate and caps the panel on the companion display', () => {
  const input = ['Sources/Mate/PanelLayout.swift', 'Tests/PanelLayout.swift']
    .map(path => readFileSync(`desktop/mate/${path}`, 'utf8')).join('\n')
  execFileSync('swift', ['-'], { input })
}, 30000)

it.skipIf(process.platform !== 'darwin')('silently archives completed tickets and keeps pending reviews on the desktop', () => {
  const input = ['DSH', 'Icons', 'Design', 'PanelLayout', 'MateApp', 'Panel', 'Views']
    .map(name => readFileSync(`desktop/mate/Sources/Mate/${name}.swift`, 'utf8').replace(/^@main$/m, ''))
    .concat(readFileSync('desktop/mate/Tests/SilentArchive.swift', 'utf8')).join('\n')
  const dir = mkdtempSync(join(tmpdir(), 'mate-notes-'))
  try {
    const binary = join(dir, 'check')
    execFileSync('swiftc', ['-', '-o', binary], { input, stdio: 'pipe' })
    execFileSync(binary)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 60000)
