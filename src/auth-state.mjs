// Serialization for RouterPlus console session state stored inside auth.refresh.

import { DEFAULT_CONSOLE_BASE } from './constants.mjs'
import { cookieValue, createCookieJar, snapshotJar } from './cookies.mjs'

const PREFIX = 'rp1:'

export function encodeSessionState({
  consoleBase = DEFAULT_CONSOLE_BASE,
  email = '',
  sessionId = '',
  orgId = '',
  keyId = '',
  keyName = '',
  keyPrefix = '',
  jar,
} = {}) {
  const payload = {
    v: 1,
    consoleBase,
    ...(email ? { email } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(keyId ? { keyId } : {}),
    ...(keyName ? { keyName } : {}),
    ...(keyPrefix ? { keyPrefix } : {}),
    cookies: jar ? snapshotJar(jar) : [],
  }
  return PREFIX + JSON.stringify(payload)
}

export function decodeSessionState(raw) {
  if (typeof raw !== 'string' || !raw.startsWith(PREFIX)) return null
  try {
    const parsed = JSON.parse(raw.slice(PREFIX.length))
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null
    return {
      v: 1,
      consoleBase: typeof parsed.consoleBase === 'string' && parsed.consoleBase
        ? parsed.consoleBase
        : DEFAULT_CONSOLE_BASE,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
      orgId: typeof parsed.orgId === 'string' ? parsed.orgId : '',
      keyId: typeof parsed.keyId === 'string' ? parsed.keyId : '',
      keyName: typeof parsed.keyName === 'string' ? parsed.keyName : '',
      keyPrefix: typeof parsed.keyPrefix === 'string' ? parsed.keyPrefix : '',
      jar: createCookieJar(Array.isArray(parsed.cookies) ? parsed.cookies : []),
    }
  } catch {
    return null
  }
}

export function apiKeyOf(auth) {
  if (!auth || typeof auth !== 'object') return ''
  return auth.key || auth.access || ''
}

export function hasConsoleSession(auth, nowMs = Date.now()) {
  const state = decodeSessionState(auth?.refresh)
  if (!state) return false
  return Boolean(
    cookieValue(state.jar, 'tm_s', nowMs)
    || cookieValue(state.jar, '__Host-rp_clerk_client', nowMs),
  )
}

export function canRefreshClerk(state, nowMs = Date.now()) {
  if (!state?.jar) return false
  return Boolean(
    cookieValue(state.jar, '__Host-rp_clerk_client', nowMs)
    || cookieValue(state.jar, '__client', nowMs),
  )
}
