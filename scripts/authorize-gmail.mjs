import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { z } from 'zod'
import { ProxyAgent } from 'undici'

const args = process.argv.slice(2)
const replies = args.includes('--replies')
const [clientFile, stateDir, dingTalkOwner, httpsProxy] = args.filter(arg => arg !== '--replies')
const sendScope = 'https://www.googleapis.com/auth/gmail.send'
const readScope = 'https://www.googleapis.com/auth/gmail.readonly'
const clientSchema = z.object({ installed: z.object({ client_id: z.string().min(1), client_secret: z.string().min(1) }) })
const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), scope: z.string() })
const accountSchema = z.object({ email: z.email().regex(/^[\x21-\x7e]+$/), email_verified: z.literal(true) })

async function json(url, options, description, dispatcher) {
  const response = await fetch(url, { ...options, dispatcher, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`${description} returned HTTP ${response.status}.`)
  return response.json()
}

async function authorize(client, dispatcher) {
  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const redirect = `http://127.0.0.1:${server.address().port}/oauth/callback`
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect, response_type: 'code',
    scope: ['openid', 'email', sendScope, ...(replies ? [readScope] : [])].join(' '), code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), state,
    access_type: 'offline', prompt: 'consent',
    ...(process.env.SUPERAGENT_GMAIL_LOGIN_HINT ? { login_hint: process.env.SUPERAGENT_GMAIL_LOGIN_HINT } : {}),
  }).toString()
  let timeout
  try {
    const code = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Google authorization timed out.')), 300_000)
      server.on('request', (request, response) => {
        const callback = new URL(request.url ?? '/', redirect)
        if (request.method !== 'GET' || callback.pathname !== '/oauth/callback' || callback.searchParams.get('state') !== state) {
          response.writeHead(400).end('Invalid authorization callback.')
          return
        }
        const value = callback.searchParams.get('code')
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('Referrer-Policy', 'no-referrer')
        response.end(value ? 'Google response received. Return to the terminal to finish.' : 'Google authorization was declined.')
        if (value) resolve(value)
        else reject(new Error('Google did not grant authorization.'))
      })
      console.log(`Open this URL and authorize the Gmail account that should receive the results.\n${url}`)
    })
    const token = tokenSchema.safeParse(await json('https://oauth2.googleapis.com/token', {
      method: 'POST', body: new URLSearchParams({
        ...client, redirect_uri: redirect, grant_type: 'authorization_code', code, code_verifier: verifier,
      }),
    }, 'Google OAuth exchange', dispatcher)).data
    if (!token?.scope.split(' ').includes(sendScope)) throw new Error('Google did not grant offline Gmail send access.')
    if (replies && !token.scope.split(' ').includes(readScope)) throw new Error('Google did not grant Gmail read access for replies.')
    const account = accountSchema.safeParse(await json('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { authorization: `Bearer ${token.access_token}` },
    }, 'Google account lookup', dispatcher)).data
    if (!account) throw new Error('Google did not return a verified email address.')
    return { email: account.email, dingTalkOwner, clientId: client.client_id, clientSecret: client.client_secret, refreshToken: token.refresh_token, ...(replies ? { replies } : {}), ...(httpsProxy ? { httpsProxy } : {}) }
  } finally {
    clearTimeout(timeout)
    server.close()
  }
}

async function main() {
  if (!clientFile || !stateDir || !/^[\w:@.+=/-]{1,160}$/.test(dingTalkOwner ?? '')) {
    throw new Error('Usage: node scripts/authorize-gmail.mjs <desktop-oauth-client.json> <DSH stateDir> <DingTalk owner open ID> [HTTPS proxy URL] [--replies]')
  }
  let client
  try { client = clientSchema.parse(JSON.parse(readFileSync(clientFile, 'utf8'))).installed }
  catch { throw new Error('Provide a Google Cloud Desktop app OAuth client JSON file.') }
  if (httpsProxy && !z.url({ protocol: /^https?$/ }).safeParse(httpsProxy).success) {
    throw new Error('The HTTPS proxy must be an HTTP or HTTPS URL.')
  }
  const proxy = httpsProxy ? new ProxyAgent(httpsProxy) : undefined
  let credentials
  try { credentials = await authorize(client, proxy) }
  finally { await proxy?.destroy() }
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await prompt.question(`Send future personal SuperAgent results to ${credentials.email}${replies ? ' and accept its replies' : ''}? [y/N] `)
    if (!/^y(?:es)?$/i.test(answer.trim())) return
  } finally { prompt.close() }
  const file = join(stateDir, 'gmail-delivery.json')
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  } finally { rmSync(temporary, { force: true }) }
  console.log('Gmail authorization saved. New eligible ticket completions can now be sent.')
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
