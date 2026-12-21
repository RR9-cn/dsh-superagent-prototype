import { mkdtemp, readdir, rm, lstat } from 'node:fs/promises'
import { redactSecrets } from '../infra/text.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pilotCommand, readPilotJson, type PilotCommand } from '../infra/pilot-cli.ts'
import type { DingTalkCli } from '../sources/dingtalk-listener.ts'
import type { DingTalkOrigin } from './dingtalk-origin.ts'

export const imageMarker = (text: string) => /\[(?:图片|image)|!\[.*?\]\(|\bmedia[_-]?id\b|\+messages-resource-download|\bdws\s+\S+\s+\S*download/i.test(text)
export const safeBody = (text: string) => imageMarker(text) ? '[图片]' : text
export type ImageReading = { status: 'unavailable' | 'uncertain'; text?: string }
const unavailable: ImageReading = { status: 'unavailable' }

// Only the fixed program goes to stdin. No message or filename is interpolated into Swift.
const vision = `
import Foundation
import ImageIO
import Vision
guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL, nil),
      CGImageSourceGetCount(src) == 1,
      let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
      let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int,
      w > 0, h > 0, w <= 12000, h <= 12000, w*h <= 24000000,
      let image = CGImageSourceCreateThumbnailAtIndex(src, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways:true, kCGImageSourceCreateThumbnailWithTransform:true,
        kCGImageSourceThumbnailMaxPixelSize:2400] as CFDictionary) else { exit(2) }
let request = VNRecognizeTextRequest()
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage:image).perform([request])
for line in (request.results ?? []).prefix(60) {
  if let candidate = line.topCandidates(1).first, candidate.confidence >= 0.5 { print(candidate.string) }
}
`
export async function localOCR(path: string, signal: AbortSignal, run = pilotCommand) {
  const result = await run('/usr/bin/swift', ['-', path], { input: vision, timeoutMs: 25000, signal })
  return result.code === 0 ? result.stdout.trim().slice(0,1200) : ''
}

export function imageReader(config: DingTalkCli, signal: AbortSignal, run: PilotCommand = pilotCommand) {
  const cache = new Map<string, Promise<ImageReading>>()
  async function read(origin: DingTalkOrigin): Promise<ImageReading> {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-image-'))
    try {
      const data = readPilotJson(await run(config.cli, ['chat','+messages-mget','--msg-ids',origin.messageId,
        '--no-reactions','--download-resources','--output-dir','images','--profile',config.profile,'--format','json'],
        { cwd, signal, timeoutMs: 12000 }), 'DingTalk image') as { messages: DingTalkOrigin[] }
      const row = data.messages[0]
      if (data.messages.length !== 1 || !row || row.messageId !== origin.messageId ||
        row.conversationId !== origin.conversationId || row.senderId !== origin.senderId) return unavailable
      // DWS may put the single resource in a per-message subdirectory.
      let path = join(cwd,'images')
      let stat = await lstat(path)
      for (let depth=0; depth<3 && stat.isDirectory(); depth++) {
        const files = await readdir(path)
        if (files.length !== 1) return unavailable
        path = join(path,files[0]!)
        stat = await lstat(path)
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8*1024*1024) return unavailable
      const text = await localOCR(path,signal,run)
      return text ? { status:'uncertain', text:redactSecrets(safeBody(text)) } : unavailable
    } finally { await rm(cwd,{recursive:true,force:true}) }
  }
  return (origin: DingTalkOrigin, version?: string) => {
    if (signal.aborted || !/^[\w:@.+=/-]{1,160}$/.test(origin.messageId)) return Promise.resolve(unavailable)
    const id = JSON.stringify([origin.conversationId,origin.messageId,origin.senderId,version])
    if (!cache.has(id)) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(id,read(origin).catch(()=>unavailable))
    }
    return cache.get(id)!
  }
}
