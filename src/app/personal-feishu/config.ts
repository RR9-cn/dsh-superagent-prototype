import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { z } from 'zod'

// DSH_PERSONAL_FEISHU_CONFIG points to a private JSON file outside the workspace.
export const configSchema = z
  .object({
    appId: z.string().regex(/^cli_[a-zA-Z0-9]+$/),
    appSecret: z.string().trim().min(8),
    ownerOpenId: z.string().regex(/^ou_[a-zA-Z0-9_-]+$/),
    chatId: z.string().regex(/^oc_[a-zA-Z0-9_-]+$/),
    verifiedBinding: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
    aliases: z.record(z.string(), z.string().regex(/^[\p{L}\p{N} _-]{1,40}$/u)).default({}),
    allStatuses: z.boolean().default(false),
    summaries: z.boolean().default(false),
    useMainModel: z.literal(false).default(false),
  })
  .strict()
export type Config = z.infer<typeof configSchema>
export function readConfig(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 65536)
      throw Error('Unsafe config')
    return configSchema.parse(JSON.parse(readFileSync(fd, 'utf8')))
  } finally {
    closeSync(fd)
  }
}
