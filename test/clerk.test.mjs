import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyResponseCookies,
  cookieHeader,
  cookieValue,
  createCookieJar,
  parseCookieString,
  splitSetCookieHeader,
} from '../src/cookies.mjs'
import {
  exchangeClerkSession,
  refreshConsoleSession,
  startEmailCodeSignIn,
  startPasswordSignIn,
  submitVerificationCode,
} from '../src/clerk.mjs'

function makeResponse(body, { status = 200, setCookies = [], headers = {} } = {}) {
  const h = new Headers(headers)
  for (const sc of setCookies) h.append('set-cookie', sc)
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  return new Response(payload, { status, headers: h })
}

test('splitSetCookieHeader preserves commas inside Expires dates', () => {
  const combined = 'tm_s=abc; Path=/; Expires=Wed, 06 Jan 2027 02:00:00 GMT; HttpOnly, __Host-rp_clerk_client=xyz; Path=/; Max-Age=3600'
  const parts = splitSetCookieHeader(combined)
  assert.equal(parts.length, 2)
  assert.match(parts[0], /^tm_s=abc/)
  assert.match(parts[1], /^__Host-rp_clerk_client=xyz/)
})

test('cookie jar parses Set-Cookie, Max-Age deletions, and pasted cookie strings', () => {
  const jar = createCookieJar()
  applyResponseCookies(jar, makeResponse('', {
    setCookies: [
      'tm_s=tok1; Path=/; Max-Age=604800; HttpOnly',
      '__Host-rp_clerk_client=cc1; Path=/; Max-Age=86400',
    ],
  }), 1000)
  assert.equal(cookieValue(jar, 'tm_s', 1000), 'tok1')
  assert.match(cookieHeader(jar, 1000), /tm_s=tok1/)

  applyResponseCookies(jar, makeResponse('', {
    setCookies: ['tm_s=; Path=/; Max-Age=0'],
  }), 2000)
  assert.equal(cookieValue(jar, 'tm_s', 2000), '')

  const rawJar = parseCookieString('raw-session-token')
  assert.equal(cookieValue(rawJar, 'tm_s'), 'raw-session-token')

  const headerJar = parseCookieString('Cookie: tm_s=from-hdr; __Host-rp_clerk_client=cc2')
  assert.equal(cookieValue(headerJar, 'tm_s'), 'from-hdr')
  assert.equal(cookieValue(headerJar, '__Host-rp_clerk_client'), 'cc2')
})

test('startPasswordSignIn handles Clerk needs_second_factor email_code flow (Client Trust)', async () => {
  const calls = []
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url, body: init.body, cookie: new Headers(init.headers).get('cookie') })
    if (url.includes('/client/sign_ins?')) {
      return makeResponse({
        response: {
          id: 'sia_123',
          status: 'needs_second_factor',
          supported_second_factors: [{ strategy: 'email_code', safe_identifier: 'd***@gmail.com' }],
        },
      }, { setCookies: ['__Host-rp_clerk_client=clerk-tok; Path=/; Max-Age=86400'] })
    }
    if (url.includes('/prepare_second_factor')) {
      return makeResponse({
        response: {
          id: 'sia_123',
          status: 'needs_second_factor',
          second_factor_verification: { strategy: 'email_code', safe_identifier: 'd***@gmail.com' },
        },
      })
    }
    if (url.includes('/attempt_second_factor')) {
      assert.match(init.body, /strategy=email_code/)
      assert.match(init.body, /code=654321/)
      return makeResponse({
        response: {
          id: 'sia_123',
          status: 'complete',
          created_session_id: 'sess_abc',
        },
        client: {
          last_active_session_id: 'sess_abc',
          sessions: [{ id: 'sess_abc', status: 'active', last_active_token: { jwt: 'jwt-1' } }],
        },
      })
    }
    if (url.endsWith('/auth/clerk/session')) {
      assert.match(init.body, /token=jwt-1/)
      return makeResponse('', {
        status: 302,
        headers: { location: '/console/pass' },
        setCookies: ['tm_s=console-session; Path=/; Max-Age=604800; HttpOnly'],
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const jar = createCookieJar()
  const step1 = await startPasswordSignIn({
    email: 'user@example.com',
    password: 'secret',
    jar,
    fetchImpl: fakeFetch,
  })
  assert.equal(step1.state, 'needs_code')
  assert.equal(step1.stage, 'second_factor')
  assert.equal(step1.strategy, 'email_code')
  assert.equal(step1.safeIdentifier, 'd***@gmail.com')

  const step2 = await submitVerificationCode({
    challenge: step1,
    code: '654 321',
    jar,
    fetchImpl: fakeFetch,
  })
  assert.equal(step2.state, 'complete')
  assert.equal(step2.sessionId, 'sess_abc')

  const exchanged = await exchangeClerkSession({
    sessionId: step2.sessionId,
    clerkJwt: step2.clerkJwt,
    jar,
    fetchImpl: fakeFetch,
  })
  assert.equal(cookieValue(exchanged.jar, 'tm_s'), 'console-session')
  assert.ok(exchanged.expiresAt > Date.now())
})

test('startEmailCodeSignIn prepares email_code first factor', async () => {
  const fakeFetch = async (url) => {
    if (url.includes('/client/sign_ins?')) {
      return makeResponse({
        response: {
          id: 'sia_email',
          status: 'needs_first_factor',
          supported_first_factors: [{ strategy: 'email_code', email_address_id: 'idn_1', safe_identifier: 'u***@example.com' }],
        },
      })
    }
    if (url.includes('/prepare_first_factor')) {
      return makeResponse({
        response: {
          id: 'sia_email',
          first_factor_verification: { strategy: 'email_code', safe_identifier: 'u***@example.com' },
        },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const step = await startEmailCodeSignIn({ email: 'user@example.com', fetchImpl: fakeFetch })
  assert.equal(step.state, 'needs_code')
  assert.equal(step.stage, 'first_factor')
  assert.equal(step.siaId, 'sia_email')
})

test('refreshConsoleSession mints fresh JWT and renews tm_s', async () => {
  const jar = createCookieJar([{ name: '__Host-rp_clerk_client', value: 'clerk-long-lived' }])
  const fakeFetch = async (url, init = {}) => {
    if (url.includes('/__clerk/v1/client?')) {
      return makeResponse({
        response: { sessions: [{ id: 'sess_live', status: 'active' }] },
      })
    }
    if (url.includes('/sessions/sess_live/tokens')) {
      return makeResponse({ jwt: 'jwt-fresh' })
    }
    if (url.endsWith('/auth/clerk/session')) {
      assert.match(init.body, /token=jwt-fresh/)
      return makeResponse('', {
        status: 302,
        headers: { location: '/console/pass' },
        setCookies: ['tm_s=fresh-tm-s; Path=/; Max-Age=604800; HttpOnly'],
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const out = await refreshConsoleSession({ jar, sessionId: 'sess_live', fetchImpl: fakeFetch })
  assert.equal(cookieValue(out.jar, 'tm_s'), 'fresh-tm-s')
  assert.equal(out.sessionId, 'sess_live')
})

test('startPasswordSignIn surfaces clear diagnostics on Clerk 429', async () => {
  const fakeFetch = async (_url, init = {}) => {
    assert.equal(new Headers(init.headers).get('connection'), 'close')
    assert.equal(init.keepalive, false)
    return makeResponse(
      { errors: [{ code: 'too_many_requests', message: 'Too many requests. Please try again in a bit.' }] },
      { status: 429, headers: { 'retry-after': '12', 'cf-ray': 'abc123-NRT' } },
    )
  }
  await assert.rejects(
    () => startPasswordSignIn({ email: 'user@example.com', password: 'pw', fetchImpl: fakeFetch }),
    (err) => err.status === 429
      && /retry-after=12/.test(err.message)
      && /cf-ray=abc123-NRT/.test(err.message)
      && /Browser session cookie/i.test(err.message),
  )
})

test('startPasswordSignIn surfaces clear message on Cloudflare challenge', async () => {
  const fakeFetch = async () => makeResponse('<html>Just a moment...</html>', {
    status: 403,
    headers: { 'cf-mitigated': 'challenge' },
  })
  await assert.rejects(
    () => startPasswordSignIn({ email: 'user@example.com', password: 'pw', fetchImpl: fakeFetch }),
    /Cloudflare verification challenge/i,
  )
})
