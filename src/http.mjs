// Header hygiene and console/API HTTP helpers.

import { DEFAULT_API_BASE, DEFAULT_CONSOLE_BASE, DEFAULT_TIMEOUT_MS } from './constants.mjs'
import { applyResponseCookies, cookieHeader } from './cookies.mjs'

export function trimBase(value, fallback = '') {
  const out = String(value ?? fallback).trim().replace(/\/+$/, '')
  return out || fallback
}

export function consoleBaseOf(options = {}) {
  return trimBase(options.consoleBase, DEFAULT_CONSOLE_BASE).replace(/\/console$/i, '')
}

export function apiBaseOf(options = {}) {
  return trimBase(options.baseUrl ?? options.apiBase, DEFAULT_API_BASE)
}

export function apiOriginOf(base) {
  return trimBase(base, DEFAULT_API_BASE).replace(/\/v1$/i, '')
}

const ALLOWED_INFERENCE_HEADERS = new Set([
  'content-type',
  'accept',
  'anthropic-version',
  'anthropic-beta',
  'x-affinity',
  'x-session-id',
  'x-session-affinity',
])

/**
 * Strip harness-identifying and ambient credential headers before sending
 * requests to api.routerplus.com. The account's virtual key is sent as
 * Authorization: Bearer, which RouterPlus accepts across Chat Completions,
 * Responses, and Anthropic Messages.
 */
export function sanitizeApiHeaders(incoming, { key = '', stream = false, userAgent = '' } = {}) {
  const headers = new Headers()
  if (incoming) {
    const source = incoming instanceof Headers ? incoming : new Headers(incoming)
    for (const [name, value] of source) {
      const lower = name.toLowerCase()
      if (!ALLOWED_INFERENCE_HEADERS.has(lower)) continue
      headers.set(lower, value)
    }
  }
  if (stream) {
    headers.set('accept', 'text/event-stream')
  } else {
    const accept = headers.get('accept')
    if (!accept || accept.trim() === '*/*') headers.set('accept', 'application/json')
  }
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  if (key) headers.set('authorization', `Bearer ${key}`)
  if (userAgent) headers.set('user-agent', String(userAgent))
  return headers
}

export function isStreamBody(body) {
  let text = ''
  if (typeof body === 'string') {
    text = body
  } else if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    try {
      text = new TextDecoder().decode(body)
    } catch {
      return false
    }
  }
  if (!text || !/"stream"\s*:\s*true/.test(text)) return false
  try {
    return JSON.parse(text)?.stream === true
  } catch {
    return true
  }
}

export function withTimeoutSignal(signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!timeoutMs || timeoutMs <= 0) return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return signal
}

export function isCloudflareChallenge(response, body = '') {
  if (response?.headers?.get?.('cf-mitigated')?.toLowerCase() === 'challenge') return true
  const status = response?.status ?? 0
  if (status !== 403 && status !== 503) return false
  return /cf-challenge|challenge-platform|just a moment|turnstile/i.test(body)
}

/**
 * Send a request to app.routerplus.com carrying and updating the session jar.
 */
export async function consoleFetch(url, {
  jar,
  consoleBase = DEFAULT_CONSOLE_BASE,
  fetchImpl = globalThis.fetch,
  method = 'GET',
  headers = {},
  body,
  redirect = 'follow',
  referer,
  origin,
  userAgent,
  keepalive,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const reqHeaders = new Headers(headers)
  if (jar) {
    const cookie = cookieHeader(jar)
    if (cookie) reqHeaders.set('cookie', cookie)
  }
  if (origin !== false && !reqHeaders.has('origin') && method !== 'GET' && method !== 'HEAD') {
    reqHeaders.set('origin', origin || consoleBase)
  }
  if (referer && !reqHeaders.has('referer')) {
    reqHeaders.set('referer', referer)
  }
  if (userAgent && !reqHeaders.has('user-agent')) {
    reqHeaders.set('user-agent', userAgent)
  }

  const init = {
    method,
    headers: reqHeaders,
    body,
    redirect,
    signal: withTimeoutSignal(signal, timeoutMs),
  }
  if (keepalive !== undefined) init.keepalive = keepalive
  const response = await fetchImpl(url, init)
  if (jar) applyResponseCookies(jar, response)
  return response
}

export function safeErrorText(value, fallback = 'Request failed') {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return fallback
  return text.slice(0, 240)
}
