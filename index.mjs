// RouterPlus Pass provider plugin for Magpie (OpenCode v1 plugin shape).
//
// Features:
// - Hardcoded RouterPlus Pass model catalog (deepseek/deepseek-v4.1-flash-1214).
// - Clerk authentication with Client Trust / email_code OTP verification,
//   passwordless email code, browser Cookie/tm_s import, or direct API key.
// - Auto-detects an existing active "RouterPlus Pass" key via GET /console/keys
//   and re-reads it with POST /console/keys/copy; if missing or not copyable,
//   creates one via POST /console/keys.
// - Reads RouterPlus Pass quota from GET /console/pass + GET /api/me (since
//   public GET /v1/usage only reports prepaid credit balance).
// - Silently refreshes the 7-day `tm_s` console cookie via Clerk client cookie.

import {
  DEFAULT_KEY_NAME,
  DEFAULT_REFRESH_LEAD_MS,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_CONCURRENCY,
  PLUGIN_NAME,
  PROVIDER,
} from './src/constants.mjs'
import { clonePassModels } from './src/models.mjs'
import { cookieExpiryMs, createCookieJar, parseCookieString } from './src/cookies.mjs'
import {
  apiKeyOf,
  canRefreshClerk,
  decodeSessionState,
  encodeSessionState,
} from './src/auth-state.mjs'
import {
  apiBaseOf,
  consoleBaseOf,
  isStreamBody,
  sanitizeApiHeaders,
} from './src/http.mjs'
import {
  exchangeClerkSession,
  refreshConsoleSession,
  startEmailCodeSignIn,
  startPasswordSignIn,
  submitVerificationCode,
} from './src/clerk.mjs'
import {
  SessionExpiredError,
  ensurePassKey,
  fetchApiUsage,
  fetchMe,
  fetchPassPage,
  toMagpieUsage,
} from './src/console.mjs'

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function buildAuthResult({
  consoleBase,
  email,
  sessionId,
  orgId,
  jar,
  keyInfo,
  expiresAt,
}) {
  const refresh = encodeSessionState({
    consoleBase,
    email,
    sessionId,
    orgId,
    keyId: keyInfo.keyId,
    keyName: keyInfo.name,
    keyPrefix: keyInfo.keyPrefix,
    jar,
  })
  const expires = expiresAt
    || cookieExpiryMs(jar, 'tm_s')
    || (Date.now() + DEFAULT_SESSION_TTL_MS)

  return {
    type: 'success',
    access: keyInfo.key,
    refresh,
    expires,
    accountId: email || keyInfo.keyPrefix || 'routerplus',
    metadata: {
      ...(email ? { email } : {}),
      keyId: keyInfo.keyId,
      keyName: keyInfo.name,
      keyPrefix: keyInfo.keyPrefix,
      keyCreated: Boolean(keyInfo.created),
      ...(keyInfo.payer ? { payer: keyInfo.payer } : {}),
    },
  }
}

async function finalizeConsoleSignIn({
  consoleBase,
  keyName,
  jar,
  sessionId = '',
  clerkJwt = '',
  email = '',
  fetchImpl,
  userAgent,
  signal,
  skipExchange = false,
}) {
  let activeSessionId = sessionId
  let expiresAt = 0

  if (!skipExchange) {
    const exchanged = await exchangeClerkSession({
      consoleBase,
      sessionId,
      clerkJwt,
      jar,
      fetchImpl,
      userAgent,
      signal,
    })
    activeSessionId = exchanged.sessionId
    expiresAt = exchanged.expiresAt
  } else {
    expiresAt = cookieExpiryMs(jar, 'tm_s') || (Date.now() + DEFAULT_SESSION_TTL_MS)
  }

  const me = await fetchMe({ consoleBase, jar, fetchImpl, userAgent, signal })
  const resolvedEmail = me.email || email

  let pass = null
  try {
    pass = await fetchPassPage({ consoleBase, jar, fetchImpl, userAgent, signal })
  } catch (error) {
    if (error instanceof SessionExpiredError) throw error
  }

  const keyInfo = await ensurePassKey({
    consoleBase,
    jar,
    keyName,
    fetchImpl,
    userAgent,
    signal,
    createIfMissing: true,
    payers: pass?.payers,
  })

  return buildAuthResult({
    consoleBase,
    email: resolvedEmail,
    sessionId: activeSessionId,
    orgId: pass?.orgId || '',
    jar,
    keyInfo,
    expiresAt,
  })
}

function makeCodeChallengeResult(challenge, { consoleBase, keyName, fetchImpl, userAgent, log }) {
  const target = challenge.safeIdentifier || challenge.email || 'your email'
  const instructions = challenge.strategy === 'totp'
    ? 'Enter the 6-digit code from your authenticator app:'
    : challenge.strategy === 'backup_code'
      ? 'Enter a backup verification code for RouterPlus:'
      : `Verification code sent to ${target}. Enter the 6-digit code from your email:`

  return {
    url: `${consoleBase}/login`,
    instructions,
    method: 'code',
    async callback(code, { signal } = {}) {
      try {
        const next = await submitVerificationCode({
          consoleBase,
          challenge,
          code,
          jar: challenge.jar,
          fetchImpl,
          userAgent,
          signal,
        })
        if (next.state === 'needs_code') {
          return {
            type: 'failed',
            error: `RouterPlus requested an additional ${next.strategy} verification step that could not be completed in one prompt. Try the "Browser session cookie" method.`,
          }
        }
        const result = await finalizeConsoleSignIn({
          consoleBase,
          keyName,
          jar: next.jar,
          sessionId: next.sessionId,
          clerkJwt: next.clerkJwt,
          email: next.email,
          fetchImpl,
          userAgent,
          signal,
        })
        log?.('info', `signed in ${result.accountId} (key ${result.metadata?.keyCreated ? 'created' : 'reused'})`)
        return result
      } catch (error) {
        if (signal?.aborted) throw error
        const msg = error?.message ?? String(error)
        log?.('warn', `verification failed: ${msg}`)
        return { type: 'failed', error: msg.slice(0, 500) }
      }
    },
  }
}

export async function server(input = {}) {
  const magpie = input.magpie
  const options = magpie?.options ?? input.options ?? {}
  const providerId = nonEmptyString(options.providerId) ?? PROVIDER
  const providerName = nonEmptyString(options.providerName) ?? PLUGIN_NAME
  const apiBase = apiBaseOf(options)
  const consoleBase = consoleBaseOf(options)
  const keyName = nonEmptyString(options.keyName) ?? DEFAULT_KEY_NAME
  const userAgent = nonEmptyString(options.userAgent) ?? ''
  const httpFetch = options.fetch ?? globalThis.fetch

  const log = (level, message) => {
    try {
      input.client?.app?.log?.({
        body: { service: providerId, level, message },
      })
    } catch {
      // Logging must never break auth or inference.
    }
  }

  async function saveAuthBody(body) {
    const set = input.client?.auth?.set
    if (typeof set !== 'function') return false
    try {
      await set({ path: { id: providerId }, body })
      return true
    } catch {
      return false
    }
  }

  async function withAuthLock(fn, fallbackAuth) {
    const lock = input.client?.auth?.lock
    if (typeof lock !== 'function') {
      return await fn(fallbackAuth, false)
    }
    let ran = false
    try {
      const result = await lock({ path: { id: providerId } }, async (stored) => {
        ran = true
        return await fn(stored ?? fallbackAuth, true)
      })
      if (!ran) return await fn(fallbackAuth, false)
      return result
    } catch {
      if (!ran) return await fn(fallbackAuth, false)
      return undefined
    }
  }

  function cardActions() {
    if (!magpie?.cardActions) return undefined
    return [
      {
        id: 'sync-key',
        label: 'Sync Pass key',
        labels: { zh: '同步 Pass Key' },
      },
      {
        id: 'open-pass',
        label: 'Open Pass console',
        labels: { zh: '打开 Pass 控制台' },
      },
    ]
  }

  function createPluginFetch(getAuth, fallbackKey) {
    return async function pluginFetch(target, init = {}) {
      const liveAuth = await getAuth().catch(() => null)
      const key = apiKeyOf(liveAuth) || fallbackKey
      const headers = sanitizeApiHeaders(init?.headers, {
        key,
        stream: isStreamBody(init?.body),
        userAgent,
      })
      return await httpFetch(target, { ...init, headers })
    }
  }

  async function tryRefreshConsole(auth, state, signal) {
    if (!canRefreshClerk(state)) return null
    const refreshed = await refreshConsoleSession({
      consoleBase: state.consoleBase || consoleBase,
      jar: state.jar,
      sessionId: state.sessionId,
      fetchImpl: httpFetch,
      userAgent,
      signal,
    })
    const nextRefresh = encodeSessionState({
      consoleBase: state.consoleBase || consoleBase,
      email: state.email,
      sessionId: refreshed.sessionId,
      orgId: state.orgId,
      keyId: state.keyId,
      keyName: state.keyName,
      keyPrefix: state.keyPrefix,
      jar: refreshed.jar,
    })
    const nextAuth = {
      ...auth,
      refresh: nextRefresh,
      expires: refreshed.expiresAt,
    }
    await saveAuthBody(nextAuth)
    return { jar: refreshed.jar, sessionId: refreshed.sessionId, expiresAt: refreshed.expiresAt, auth: nextAuth }
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      cfg.provider[providerId] ??= {
        name: providerName,
        npm: '@ai-sdk/openai-compatible',
        api: apiBase,
        keysUrl: `${consoleBase}/console/keys`,
        models: clonePassModels(),
      }
    },

    auth: {
      provider: providerId,
      maxConcurrency: MAX_CONCURRENCY,
      keysUrl: `${consoleBase}/console/keys`,
      refreshLead: DEFAULT_REFRESH_LEAD_MS,

      methods: [
        {
          type: 'oauth',
          label: 'Email & Password (auto Pass key)',
          prompts: [
            {
              type: 'text',
              key: 'email',
              message: 'RouterPlus email address',
              placeholder: 'you@example.com',
              validate: (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? '').trim()) ? undefined : 'Enter a valid email address'),
            },
            {
              type: 'password',
              key: 'password',
              message: 'RouterPlus password',
              validate: (v) => (String(v ?? '').length > 0 ? undefined : 'Enter your password'),
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const email = String(inputs?.email ?? '').trim()
            const password = String(inputs?.password ?? '')
            if (!email || !password) {
              return { type: 'failed', error: 'Email and password are required.' }
            }
            try {
              const step = await startPasswordSignIn({
                consoleBase,
                email,
                password,
                jar: createCookieJar(),
                fetchImpl: httpFetch,
                userAgent,
                signal,
              })
              if (step.state === 'needs_code') {
                return makeCodeChallengeResult(step, { consoleBase, keyName, fetchImpl: httpFetch, userAgent, log })
              }
              const result = await finalizeConsoleSignIn({
                consoleBase,
                keyName,
                jar: step.jar,
                sessionId: step.sessionId,
                clerkJwt: step.clerkJwt,
                email: step.email,
                fetchImpl: httpFetch,
                userAgent,
                signal,
              })
              log('info', `signed in ${result.accountId} (key ${result.metadata?.keyCreated ? 'created' : 'reused'})`)
              return {
                url: `${consoleBase}/console/pass`,
                instructions: 'Completing RouterPlus sign-in…',
                method: 'auto',
                async callback() {
                  return result
                },
              }
            } catch (error) {
              if (signal?.aborted) throw error
              const msg = error?.message ?? String(error)
              log('warn', `password sign-in failed: ${msg}`)
              return { type: 'failed', error: msg.slice(0, 500) }
            }
          },
        },
        {
          type: 'oauth',
          label: 'Email code (passwordless, auto Pass key)',
          prompts: [
            {
              type: 'text',
              key: 'email',
              message: 'RouterPlus email address',
              placeholder: 'you@example.com',
              validate: (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? '').trim()) ? undefined : 'Enter a valid email address'),
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const email = String(inputs?.email ?? '').trim()
            if (!email) return { type: 'failed', error: 'Email is required.' }
            try {
              const step = await startEmailCodeSignIn({
                consoleBase,
                email,
                jar: createCookieJar(),
                fetchImpl: httpFetch,
                userAgent,
                signal,
              })
              if (step.state === 'needs_code') {
                return makeCodeChallengeResult(step, { consoleBase, keyName, fetchImpl: httpFetch, userAgent, log })
              }
              const result = await finalizeConsoleSignIn({
                consoleBase,
                keyName,
                jar: step.jar,
                sessionId: step.sessionId,
                clerkJwt: step.clerkJwt,
                email: step.email,
                fetchImpl: httpFetch,
                userAgent,
                signal,
              })
              return {
                url: `${consoleBase}/console/pass`,
                instructions: 'Completing RouterPlus sign-in…',
                method: 'auto',
                async callback() {
                  return result
                },
              }
            } catch (error) {
              if (signal?.aborted) throw error
              const msg = error?.message ?? String(error)
              log('warn', `email-code sign-in failed: ${msg}`)
              return { type: 'failed', error: msg.slice(0, 500) }
            }
          },
        },
        {
          type: 'oauth',
          label: 'Browser session cookie (tm_s / Cookie)',
          prompts: [
            {
              type: 'password',
              key: 'cookie',
              message: 'Paste Cookie header from app.routerplus.com (or tm_s value)',
              placeholder: 'tm_s=...; __Host-rp_clerk_client=...',
              validate: (v) => (String(v ?? '').trim().length > 0 ? undefined : 'Paste a cookie value'),
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const raw = String(inputs?.cookie ?? '').trim()
            if (!raw) return { type: 'failed', error: 'Cookie is required.' }
            const jar = parseCookieString(raw)
            try {
              const result = await finalizeConsoleSignIn({
                consoleBase,
                keyName,
                jar,
                fetchImpl: httpFetch,
                userAgent,
                signal,
                skipExchange: true,
              })
              log('info', `cookie sign-in ${result.accountId} (key ${result.metadata?.keyCreated ? 'created' : 'reused'})`)
              return {
                url: `${consoleBase}/console/pass`,
                instructions: 'Validating RouterPlus session and syncing Pass key…',
                method: 'auto',
                async callback() {
                  return result
                },
              }
            } catch (error) {
              if (signal?.aborted) throw error
              const msg = error?.message ?? String(error)
              log('warn', `cookie sign-in failed: ${msg}`)
              return { type: 'failed', error: msg.slice(0, 500) }
            }
          },
        },
        {
          type: 'api',
          label: 'RouterPlus API key (no Pass quota)',
          placeholder: 'tm_vk_...',
        },
      ],

      async refresh(auth) {
        const state = decodeSessionState(auth?.refresh)
        if (!state || !canRefreshClerk(state)) return undefined
        const refreshed = await refreshConsoleSession({
          consoleBase: state.consoleBase || consoleBase,
          jar: state.jar,
          sessionId: state.sessionId,
          fetchImpl: httpFetch,
          userAgent,
        })
        return {
          refresh: encodeSessionState({
            consoleBase: state.consoleBase || consoleBase,
            email: state.email,
            sessionId: refreshed.sessionId,
            orgId: state.orgId,
            keyId: state.keyId,
            keyName: state.keyName,
            keyPrefix: state.keyPrefix,
            jar: refreshed.jar,
          }),
          expires: refreshed.expiresAt,
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        const state = decodeSessionState(auth?.refresh)
        const actions = cardActions()

        if (!state) {
          if (!key) return { error: 'Not signed in', windows: [] }
          const apiRes = await fetchApiUsage({ apiBase, apiKey: key, fetchImpl: httpFetch, userAgent }).catch(() => ({ status: 0, data: null }))
          const out = toMagpieUsage({ apiUsage: apiRes.data, actions })
          out.error = 'Pass quota requires web sign-in (Email & Password, Email code, or Cookie). Showing prepaid credit only.'
          out.signIn = 'kept'
          return out
        }

        const base = state.consoleBase || consoleBase
        const readOnce = async (jar) => {
          const [me, pass] = await Promise.all([
            fetchMe({ consoleBase: base, jar, fetchImpl: httpFetch, userAgent }),
            fetchPassPage({ consoleBase: base, jar, fetchImpl: httpFetch, userAgent }),
          ])
          return { me, pass }
        }

        try {
          const { me, pass } = await readOnce(state.jar)
          return toMagpieUsage({ pass, me, email: state.email || auth?.accountId, actions })
        } catch (error) {
          if (error instanceof SessionExpiredError && canRefreshClerk(state)) {
            try {
              const refreshed = await withAuthLock(async (stored) => {
                const liveState = decodeSessionState(stored?.refresh) ?? state
                return await tryRefreshConsole(stored ?? auth, liveState)
              }, auth)
              if (refreshed?.jar) {
                const { me, pass } = await readOnce(refreshed.jar)
                return toMagpieUsage({ pass, me, email: state.email || auth?.accountId, actions })
              }
            } catch (refreshError) {
              log('warn', `console refresh failed: ${refreshError?.message ?? refreshError}`)
            }
          }

          if (error instanceof SessionExpiredError) {
            const apiRes = key
              ? await fetchApiUsage({ apiBase, apiKey: key, fetchImpl: httpFetch, userAgent }).catch(() => ({ status: 0, data: null }))
              : { data: null }
            const out = toMagpieUsage({ apiUsage: apiRes.data, email: state.email || auth?.accountId, actions })
            out.error = 'RouterPlus console session expired; sign in again to refresh Pass quota.'
            // Keep the account active when the virtual API key itself has not returned 401.
            out.signIn = 'kept'
            return out
          }

          return {
            error: `RouterPlus Pass quota read failed: ${error?.message ?? error}`,
            windows: [],
            ...(actions ? { actions } : {}),
            signIn: 'kept',
          }
        }
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        const auth = await getAuth()
        const state = decodeSessionState(auth?.refresh)
        const base = state?.consoleBase || consoleBase
        if (id === 'open-pass') {
          return { url: `${base}/console/pass` }
        }
        if (id !== 'sync-key') {
          throw new Error(`Unknown action: ${id}`)
        }
        if (!state) {
          throw new Error('Syncing a Pass key requires a web session sign-in (Email & Password, Email code, or Cookie).')
        }

        const runSync = async (jar) => {
          let pass = null
          try {
            pass = await fetchPassPage({ consoleBase: base, jar, fetchImpl: httpFetch, userAgent, signal })
          } catch (error) {
            if (error instanceof SessionExpiredError) throw error
          }
          const keyInfo = await ensurePassKey({
            consoleBase: base,
            jar,
            keyName,
            fetchImpl: httpFetch,
            userAgent,
            signal,
            createIfMissing: true,
            payers: pass?.payers,
          })
          return { keyInfo, orgId: pass?.orgId || state.orgId }
        }

        let jar = state.jar
        let synced
        try {
          synced = await runSync(jar)
        } catch (error) {
          if (error instanceof SessionExpiredError && canRefreshClerk(state)) {
            const refreshed = await tryRefreshConsole(auth, state, signal)
            if (!refreshed) throw error
            jar = refreshed.jar
            synced = await runSync(jar)
          } else {
            throw error
          }
        }

        const { keyInfo, orgId } = synced
        const nextRefresh = encodeSessionState({
          consoleBase: base,
          email: state.email,
          sessionId: state.sessionId,
          orgId,
          keyId: keyInfo.keyId,
          keyName: keyInfo.name,
          keyPrefix: keyInfo.keyPrefix,
          jar,
        })
        await saveAuthBody({
          ...auth,
          access: keyInfo.key,
          refresh: nextRefresh,
          metadata: {
            ...(auth?.metadata ?? {}),
            keyId: keyInfo.keyId,
            keyName: keyInfo.name,
            keyPrefix: keyInfo.keyPrefix,
            keyCreated: Boolean(keyInfo.created),
            ...(keyInfo.payer ? { payer: keyInfo.payer } : {}),
          },
        })

        const verbEn = keyInfo.created ? 'Created' : 'Synced'
        const verbZh = keyInfo.created ? '已创建' : '已同步'
        return {
          message: `${verbEn} ${keyInfo.name} (${keyInfo.keyPrefix}…)`,
          messages: {
            zh: `${verbZh} ${keyInfo.name}（${keyInfo.keyPrefix}…）`,
            en: `${verbEn} ${keyInfo.name} (${keyInfo.keyPrefix}…)`,
          },
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return {}
        return {
          baseURL: apiBase,
          apiKey: key,
          fetch: createPluginFetch(getAuth, key),
        }
      },
    },

    provider: {
      id: providerId,
      async models() {
        return clonePassModels()
      },
    },

    async 'chat.headers'(chatInput, output) {
      const pid = chatInput?.model?.providerID
      if (![providerId, `${providerId}-plugin`].includes(pid)) return
      if (!chatInput?.sessionID) return
      output.headers['x-affinity'] = chatInput.sessionID
      output.headers['x-session-id'] = chatInput.sessionID
    },
  }
}

export default { id: PROVIDER, server }

export const _internal = {
  PROVIDER,
  PLUGIN_NAME,
  DEFAULT_KEY_NAME,
  MAX_CONCURRENCY,
  buildAuthResult,
  finalizeConsoleSignIn,
  timeoutMs: DEFAULT_TIMEOUT_MS,
}
