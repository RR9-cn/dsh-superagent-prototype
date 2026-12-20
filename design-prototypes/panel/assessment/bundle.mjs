import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const base = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(resolve(base, p), 'utf8')
writeFileSync(
  process.argv[2] || resolve(base, 'preview.html'),
  read('index.html')
    .replace(/<link rel="stylesheet" href="([^"]+)"\s*\/?>/g, (_, p) => '<style>' + read(p) + '</style>')
    .replace(/<script src="([^"]+)"><\/script>/g, (_, p) => '<script>' + read(p) + '</script>'),
)
