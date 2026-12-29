// Opt-in live integration probe for RouterPlus Pass.
// Never hardcodes credentials: read from environment variables only.
//
// Usage (PowerShell):
//   $env:RP_COOKIE = "tm_s=...; __Host-rp_clerk_client=..."
//   npm run probe
// Optional:
//   $env:RP_TEST_CHAT = "1"        # also send a tiny 1-token chat/completions check
//   $env:RP_TEST_KEY_CYCLE = "1"   # create a temp key, verify copy/read, then disable it

import { parseCookieString } from '../src/cookies.mjs'
import { encodeSessionState } from '../src/auth-state.mjs'
import {
  copyExistingKey,
  createVirtualKey,
  disableVirtualKey,
  ensurePassKey,
  fetchKeysList,
} from '../src/console.mjs'
import { server } from '../index.mjs'

const rawCookie = process.env.RP_COOKIE || ''
if (!rawCookie) {
  console.error('Set RP_COOKIE to a Cookie header or tm_s value from https://app.routerplus.com')
  process.exit(1)
}

const jar = parseCookieString(rawCookie)
const plugin = await server({ magpie: { cardActions: true } })

console.log('1) Testing cookie sign-in (auto-detect/create RouterPlus Pass key)...')
const cookieMethod = plugin.auth.methods.find((m) => /cookie/i.test(m.label))
const authStarted = await cookieMethod.authorize({ cookie: rawCookie })
if (authStarted?.type === 'failed') {
  throw new Error(`Sign-in failed: ${authStarted.error}`)
}
const auth = await authStarted.callback()
if (auth?.type !== 'success') {
  throw new Error(`Callback failed: ${auth?.error}`)
}
console.log('   accountId:', auth.accountId, 'keyPrefix:', auth.metadata?.keyPrefix, 'keyCreated:', auth.metadata?.keyCreated)

console.log('2) Testing auth.usage()...')
const usage = await plugin.auth.usage(async () => auth)
console.log('   usage:', JSON.stringify(usage, null, 2))

console.log('3) Testing provider.models()...')
const models = await plugin.provider.models({}, { auth })
console.log('   models:', Object.keys(models))

console.log('4) Testing ensurePassKey reuse (must not create duplicate)...')
const reused = await ensurePassKey({ jar })
console.log('   reused created:', reused.created, 'prefix:', reused.keyPrefix)

if (process.env.RP_TEST_KEY_CYCLE === '1') {
  console.log('5) Testing create -> list -> copy -> disable cycle on temporary key...')
  const name = `magpie-probe-${Date.now()}`
  const created = await createVirtualKey({ jar, name })
  try {
    const listed = await fetchKeysList({ jar })
    const found = listed.find((k) => k.keyId === created.keyId)
    if (!found || !found.active || !found.copyable) {
      throw new Error(`Created key missing or unexpected state: ${JSON.stringify(found)}`)
    }
    const copied = await copyExistingKey({ jar, keyId: created.keyId })
    if (!copied.ok || copied.key !== created.key) {
      throw new Error('Copied key did not match created key')
    }
    console.log('   create/list/copy verified for', created.keyPrefix)
  } finally {
    await disableVirtualKey({ jar, keyId: created.keyId })
    const after = await fetchKeysList({ jar })
    const disabledRow = after.find((k) => k.keyId === created.keyId)
    console.log('   disabled active?', disabledRow?.active)
  }
}

if (process.env.RP_TEST_CHAT === '1') {
  console.log('6) Testing inference via auth.loader()...')
  const loaded = await plugin.auth.loader(async () => ({
    ...auth,
    refresh: auth.refresh || encodeSessionState({ email: auth.accountId, jar }),
  }))
  const res = await loaded.fetch(`${loaded.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1214',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with just: ok' }],
    }),
  })
  const text = await res.text()
  console.log('   chat status:', res.status, 'cost:', JSON.parse(text)?.usage?.cost)
}

console.log('Done.')
