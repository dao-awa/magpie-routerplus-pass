import test from 'node:test'
import assert from 'node:assert/strict'
import { server } from '../index.mjs'
import { encodeSessionState } from '../src/auth-state.mjs'
import { createCookieJar } from '../src/cookies.mjs'

function makePassHtml(usedText = '$12.50 <small>of $125 used</small>') {
  return `
    <div class="ps-used">${usedText}</div>
    <div class="ps-bar" aria-label="10% used"></div>
    <div class="ps-facts"><span>Renews January 29 for $5</span></div>
    <div class="ps-tier on"><span class="ps-tier-name"><b>Pass</b><span>$125 of usage</span></span><span class="ps-tier-price">$5 a month</span></div>
  `
}

function makeKeysHtml() {
  return `
    <div class="kx-tr" role="row">
      <div class="kx-n"><span class="nm">RouterPlus Pass</span></div>
      <div class="kx-pre"><span>tm_vk_existing…</span><button data-key-copy="k-1"></button></div>
      <span class="pill live">active</span>
    </div>
  `
}

test('config hook registers routerplus provider with hardcoded Pass model', async () => {
  const plugin = await server({ magpie: { options: {} } })
  const cfg = {}
  await plugin.config(cfg)
  assert.ok(cfg.provider.routerplus)
  assert.equal(cfg.provider.routerplus.api, 'https://api.routerplus.com/v1')
  assert.equal(cfg.provider.routerplus.npm, '@ai-sdk/openai-compatible')
  const model = cfg.provider.routerplus.models['deepseek/deepseek-v4.1-flash-1214']
  assert.ok(model)
  assert.equal(model.limit.context, 1_040_000)
  assert.equal(model.reasoning, true)
  assert.equal(model.attachment, true)
  assert.deepEqual(model.modalities.input, ['text', 'image'])
  assert.equal(model.tag, 'Pass')
})

test('email + password login handles OTP verification and auto-reads existing RouterPlus Pass key', async () => {
  const fakeFetch = async (url, init = {}) => {
    if (url.includes('/client/sign_ins?')) {
      return new Response(JSON.stringify({
        response: {
          id: 'sia_1',
          status: 'needs_second_factor',
          supported_second_factors: [{ strategy: 'email_code', safe_identifier: 'u***@example.com' }],
        },
      }), { status: 200, headers: { 'set-cookie': '__Host-rp_clerk_client=cc; Path=/; Max-Age=86400' } })
    }
    if (url.includes('/prepare_second_factor')) {
      return new Response(JSON.stringify({ response: { id: 'sia_1' } }), { status: 200 })
    }
    if (url.includes('/attempt_second_factor')) {
      return new Response(JSON.stringify({
        response: { id: 'sia_1', status: 'complete', created_session_id: 'sess_1' },
        client: { sessions: [{ id: 'sess_1', status: 'active', last_active_token: { jwt: 'jwt-1' } }] },
      }), { status: 200 })
    }
    if (url.endsWith('/auth/clerk/session')) {
      return new Response('', {
        status: 302,
        headers: { location: '/console/pass', 'set-cookie': 'tm_s=s1; Path=/; Max-Age=604800' },
      })
    }
    if (url.endsWith('/api/me')) {
      return new Response(JSON.stringify({ email: 'user@example.com', balance_usd: '0.00' }), { status: 200 })
    }
    if (url.endsWith('/console/pass')) {
      return new Response(makePassHtml('$0 <small>of $125 used</small>'), { status: 200 })
    }
    if (url.endsWith('/console/keys') && (!init.method || init.method === 'GET')) {
      return new Response(makeKeysHtml(), { status: 200 })
    }
    if (url.endsWith('/console/keys/copy')) {
      return new Response(JSON.stringify({ key_id: 'k-1', key: 'tm_vk_existing_secret' }), { status: 200 })
    }
    throw new Error(`Unexpected: ${init.method || 'GET'} ${url}`)
  }

  const plugin = await server({ magpie: { options: { fetch: fakeFetch }, cardActions: true } })
  const pwdMethod = plugin.auth.methods[0]
  const challenge = await pwdMethod.authorize({ email: 'user@example.com', password: 'pw' })
  assert.equal(challenge.method, 'code')
  assert.equal(challenge.url, '')
  assert.match(challenge.instructions, /u\*\*\*@example\.com/)

  const done = await challenge.callback('123456')
  assert.equal(done.type, 'success')
  assert.equal(done.access, 'tm_vk_existing_secret')
  assert.equal(done.accountId, 'user@example.com')
  assert.equal(done.metadata.keyCreated, false)
  assert.ok(done.refresh.startsWith('rp1:'))
})

test('usage refreshes expired tm_s via Clerk cookie and keeps auth active on refresh failure', async () => {
  let saved
  let expiredFirst = true
  const fakeFetch = async (url) => {
    if (url.endsWith('/console/pass')) {
      if (expiredFirst) {
        return new Response('', { status: 302, headers: { location: '/login?next=%2Fconsole%2Fpass' } })
      }
      return new Response(makePassHtml(), { status: 200 })
    }
    if (url.endsWith('/api/me')) {
      return new Response(JSON.stringify(expiredFirst ? {} : { email: 'user@example.com', balance_usd: '3.20' }), { status: 200 })
    }
    if (url.includes('/__clerk/v1/client?')) {
      return new Response(JSON.stringify({ response: { sessions: [{ id: 'sess_1', status: 'active' }] } }), { status: 200 })
    }
    if (url.includes('/sessions/sess_1/tokens')) {
      return new Response(JSON.stringify({ jwt: 'jwt-new' }), { status: 200 })
    }
    if (url.endsWith('/auth/clerk/session')) {
      expiredFirst = false
      return new Response('', {
        status: 302,
        headers: { location: '/console/pass', 'set-cookie': 'tm_s=s2; Path=/; Max-Age=604800' },
      })
    }
    throw new Error(`Unexpected: ${url}`)
  }

  const jar = createCookieJar([
    { name: 'tm_s', value: 'old' },
    { name: '__Host-rp_clerk_client', value: 'cc-long' },
  ])
  const auth = {
    type: 'oauth',
    access: 'tm_vk_abc',
    refresh: encodeSessionState({ email: 'user@example.com', sessionId: 'sess_1', jar }),
    expires: Date.now() - 1000,
    accountId: 'user@example.com',
  }
  const plugin = await server({
    magpie: { options: { fetch: fakeFetch }, cardActions: true },
    client: { auth: { set: async ({ body }) => { saved = body } } },
  })
  const usage = await plugin.auth.usage(async () => auth)
  assert.equal(usage.plan, 'Pass')
  assert.equal(usage.windows[0].used, 10)
  assert.equal(usage.windows[0].amount, 12.5)
  assert.equal(usage.balance, '$3.20')
  assert.ok(saved?.refresh?.includes('s2'))
  assert.equal(usage.actions.length, 2)
})

test('usage on API-key-only account returns prepaid balance with signIn=kept', async () => {
  const fakeFetch = async (url) => {
    if (url === 'https://api.routerplus.com/v1/usage') {
      return new Response(JSON.stringify({ balance_usd: 4.5 }), { status: 200 })
    }
    throw new Error(`Unexpected: ${url}`)
  }
  const plugin = await server({ magpie: { options: { fetch: fakeFetch } } })
  const usage = await plugin.auth.usage(async () => ({ type: 'api', key: 'tm_vk_only' }))
  assert.equal(usage.balance, '$4.50')
  assert.equal(usage.signIn, 'kept')
  assert.match(usage.error, /web sign-in/i)
})

test('loader strips harness headers and injects Bearer key dynamically', async () => {
  let capturedHeaders
  const fakeFetch = async (_url, init) => {
    capturedHeaders = new Headers(init.headers)
    return new Response('{}', { status: 200 })
  }
  const plugin = await server({ magpie: { options: { fetch: fakeFetch } } })
  const loaded = await plugin.auth.loader(async () => ({ type: 'oauth', access: 'tm_vk_live' }))
  assert.equal(loaded.baseURL, 'https://api.routerplus.com/v1')
  await loaded.fetch('https://api.routerplus.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'user-agent': 'spoof-harness/1.0',
      cookie: 'ambient=secret',
      'x-magpie-caller-agent': 'claude',
      'x-session-id': 'sess-42',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1214', stream: true, messages: [] }),
  })
  assert.equal(capturedHeaders.get('authorization'), 'Bearer tm_vk_live')
  assert.equal(capturedHeaders.get('accept'), 'text/event-stream')
  assert.equal(capturedHeaders.get('x-session-id'), 'sess-42')
  assert.equal(capturedHeaders.get('anthropic-version'), '2023-06-01')
  assert.equal(capturedHeaders.get('user-agent'), null)
  assert.equal(capturedHeaders.get('cookie'), null)
  assert.equal(capturedHeaders.get('x-magpie-caller-agent'), null)
})

test('chat.headers sets session affinity headers for routerplus models', async () => {
  const plugin = await server({})
  const out = { headers: {} }
  await plugin['chat.headers']({ model: { providerID: 'routerplus' }, sessionID: 'abc-123' }, out)
  assert.equal(out.headers['x-affinity'], 'abc-123')
  assert.equal(out.headers['x-session-id'], 'abc-123')

  const other = { headers: {} }
  await plugin['chat.headers']({ model: { providerID: 'openai' }, sessionID: 'abc-123' }, other)
  assert.deepEqual(other.headers, {})
})

test('sync-key action updates stored auth with freshly synced key', async () => {
  let saved
  const fakeFetch = async (url, init = {}) => {
    if (url.endsWith('/console/pass')) return new Response(makePassHtml(), { status: 200 })
    if (url.endsWith('/console/keys') && (!init.method || init.method === 'GET')) {
      return new Response(makeKeysHtml(), { status: 200 })
    }
    if (url.endsWith('/console/keys/copy')) {
      return new Response(JSON.stringify({ key_id: 'k-1', key: 'tm_vk_synced' }), { status: 200 })
    }
    throw new Error(`Unexpected: ${url}`)
  }
  const jar = createCookieJar([{ name: 'tm_s', value: 'valid-s' }])
  const auth = {
    type: 'oauth',
    access: 'tm_vk_old',
    refresh: encodeSessionState({ email: 'user@example.com', jar }),
    accountId: 'user@example.com',
  }
  const plugin = await server({
    magpie: { options: { fetch: fakeFetch }, cardActions: true },
    client: { auth: { set: async ({ body }) => { saved = body } } },
  })
  const res = await plugin.auth.action(async () => auth, 'routerplus', { id: 'sync-key' })
  assert.match(res.message, /Synced RouterPlus Pass/)
  assert.equal(saved.access, 'tm_vk_synced')
})
