// RouterPlus web console client (DOM-free HTML parsers + API helpers).
//
// There is no public API endpoint for RouterPlus Pass quota: GET /v1/usage only
// returns prepaid credit balance. Pass usage and virtual key management live on
// app.routerplus.com under the authenticated `tm_s` session cookie:
//   - GET  /api/me               -> { email, balance_usd, pass_offer }
//   - GET  /console/pass         -> Pass quota HTML (.ps-used, .ps-bar, .ps-facts, .ps-tier.on, .ps-keys)
//   - GET  /console/keys         -> API key table HTML (.kx-tr)
//   - POST /console/keys         -> create key { name } -> { key_id, key, key_prefix, copyable }
//   - POST /console/keys/copy    -> re-read copyable key { key_id } -> { key_id, key }
//   - POST /console/keys/disable -> disable key (form-encoded key_id)

import { DEFAULT_CONSOLE_BASE, DEFAULT_KEY_NAME } from './constants.mjs'
import { apiOriginOf, consoleFetch, isCloudflareChallenge, safeErrorText } from './http.mjs'

export class SessionExpiredError extends Error {
  constructor(message = 'RouterPlus console session expired; sign in again.') {
    super(message)
    this.name = 'SessionExpiredError'
    this.code = 'SESSION_EXPIRED'
  }
}

const MONTHS = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
}

export function decodeEntities(str) {
  return String(str ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

export function stripTags(html) {
  return decodeEntities(String(html ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function parseMoney(raw) {
  const cleaned = String(raw ?? '').replace(/[$,\s]/g, '')
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : undefined
}

function isLoginRedirect(response, body = '') {
  const status = response?.status ?? 0
  if (status === 401) return true
  if (status >= 300 && status < 400) {
    const loc = response?.headers?.get?.('location') || ''
    if (/\/login\b/i.test(loc)) return true
  }
  if (response?.url && /\/login\b/i.test(response.url)) return true
  if (body && /id=["']clerk-entry-form["']|<title>\s*Sign in\b/i.test(body)) return true
  return false
}

async function fetchWithRetry(url, opts) {
  let lastRes
  for (let attempt = 0; attempt < 2; attempt += 1) {
    lastRes = await consoleFetch(url, { ...opts, redirect: 'manual' })
    if (lastRes.status !== 502 && lastRes.status !== 503 && lastRes.status !== 504) {
      return lastRes
    }
    if (attempt === 0) {
      await lastRes.body?.cancel?.().catch(() => {})
      await new Promise((r) => setTimeout(r, 400))
    }
  }
  return lastRes
}

async function fetchConsoleText(url, opts) {
  const res = await fetchWithRetry(url, opts)
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers?.get?.('location') || ''
    if (/\/login\b/i.test(loc)) {
      throw new SessionExpiredError()
    }
    throw new Error(`Unexpected redirect from ${url} (${res.status} -> ${loc})`)
  }
  const text = await res.text()
  if (isCloudflareChallenge(res, text)) {
    throw new Error('RouterPlus returned a Cloudflare verification challenge; try again later or re-import cookies.')
  }
  if (isLoginRedirect(res, text)) {
    throw new SessionExpiredError()
  }
  if (!res.ok) {
    throw new Error(`RouterPlus console returned ${res.status} for ${new URL(url).pathname}`)
  }
  return text
}

/**
 * Resolve a date like "January 29" against `now` (handling year rollover).
 */
export function parseRenewalDate(text, now = new Date()) {
  const match = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/i.exec(String(text ?? ''))
  if (!match) return undefined
  const month = MONTHS[match[1].toLowerCase()]
  const day = Number(match[2])
  if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) return undefined
  let year = match[3] ? Number(match[3]) : now.getUTCFullYear()
  let dt = new Date(Date.UTC(year, month, day, 0, 0, 0))
  if (!match[3]) {
    // If the month/day already passed (allowing a 1-day tolerance for timezone),
    // treat it as next year (e.g. "January 29" viewed on December 29, 2026 -> 2027-01-29).
    const cutoff = now.getTime() - 24 * 60 * 60 * 1000
    if (dt.getTime() < cutoff) {
      dt = new Date(Date.UTC(year + 1, month, day, 0, 0, 0))
    }
  }
  return dt.toISOString()
}

/**
 * Extract balanced <div ...>...</div> blocks starting at a pattern match.
 */
function extractDivBlocks(html, openTagRegex) {
  const blocks = []
  const re = new RegExp(openTagRegex.source, openTagRegex.flags.includes('g') ? openTagRegex.flags : `${openTagRegex.flags}g`)
  let match
  while ((match = re.exec(html)) !== null) {
    const start = match.index
    let depth = 0
    const tagRe = /<\/?div\b[^>]*>/gi
    tagRe.lastIndex = start
    let tag
    let end = html.length
    while ((tag = tagRe.exec(html)) !== null) {
      if (tag[0].startsWith('</')) {
        depth -= 1
        if (depth === 0) {
          end = tag.index + tag[0].length
          break
        }
      } else if (!tag[0].endsWith('/>')) {
        depth += 1
      }
    }
    blocks.push({ openTag: match[0], html: html.slice(start, end) })
  }
  return blocks
}

/**
 * Parse GET /console/keys HTML into structured key records (no DOM needed).
 */
export function parseKeysHtml(html) {
  const rows = extractDivBlocks(String(html ?? ''), /<div\b[^>]*class="[^"]*\bkx-tr\b[^"]*"[^>]*>/i)
  const keys = []
  for (const row of rows) {
    if (row.html.includes('role="columnheader"')) continue
    const nameMatch = /<span\b[^>]*class="[^"]*\bnm\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(row.html)
    if (!nameMatch) continue
    const name = stripTags(nameMatch[1])
    const subMatch = /<div\b[^>]*class="[^"]*\bkx-sub\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(row.html)
    const sub = subMatch ? stripTags(subMatch[1]) : ''
    const preMatch = /<div\b[^>]*class="[^"]*\bkx-pre\b[^"]*"[^>]*>[\s\S]*?<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(row.html)
    const prefix = preMatch ? stripTags(preMatch[1]).replace(/[….]+$/, '') : ''

    const copyBtnMatch = /data-key-copy="([^"]+)"/i.exec(row.html)
    const copyFormMatch = /action="\/console\/keys\/copy"[\s\S]*?name="key_id"\s+value="([^"]+)"/i.exec(row.html)
    const capMatch = /data-key="([^"]+)"/i.exec(row.html)
    const keyId = decodeEntities(copyBtnMatch?.[1] || copyFormMatch?.[1] || capMatch?.[1] || '')
    const copyable = Boolean(copyBtnMatch?.[1] || copyFormMatch?.[1])

    const rowDisabled = /\boff\b/.test(/class="([^"]*)"/i.exec(row.openTag)?.[1] || '')
    const pillMatch = /<span\b[^>]*class="[^"]*\bpill\b([^"]*)"[^>]*>([\s\S]*?)<\/span>/i.exec(row.html)
    const pillClass = pillMatch?.[1] || ''
    const pillText = pillMatch ? stripTags(pillMatch[2]).toLowerCase() : ''
    const active = !rowDisabled && !/\bdown\b/.test(pillClass) && pillText !== 'disabled'

    keys.push({
      name,
      sub,
      prefix,
      keyId,
      active,
      copyable,
      status: active ? (pillText || 'active') : (pillText || 'disabled'),
    })
  }
  return keys
}

/**
 * Parse the per-key payer table ("Choose what each key uses") on /console/pass.
 */
export function parsePassPayersHtml(html) {
  const tableMatch = /class="[^"]*\bps-keys\b[^"]*"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i.exec(String(html ?? ''))
  if (!tableMatch) return []
  const payers = []
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  let tr
  while ((tr = trRe.exec(tableMatch[1])) !== null) {
    const rowHtml = tr[1]
    const tds = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])
    if (tds.length < 2) continue
    const prefixMatch = /<span\b[^>]*class="[^"]*\bmuted\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(tds[0])
    const prefix = prefixMatch ? stripTags(prefixMatch[1]).replace(/[….]+$/, '') : ''
    const name = stripTags(tds[0].replace(/<span\b[^>]*class="[^"]*\bmuted\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ''))
    const usesText = stripTags(tds[1]).toLowerCase()
    const keyIdMatch = /name="key_id"\s+value="([^"]+)"/i.exec(rowHtml)
    const targetPayerMatch = /name="payer"\s+value="([^"]+)"/i.exec(rowHtml)
    let payer = 'unknown'
    if (usesText.includes('pass')) payer = 'pass'
    else if (usesText.includes('credit')) payer = 'credit'
    else if (targetPayerMatch?.[1] === 'credit') payer = 'pass'
    else if (targetPayerMatch?.[1] === 'pass') payer = 'credit'

    payers.push({
      keyId: keyIdMatch ? decodeEntities(keyIdMatch[1]) : '',
      name,
      prefix,
      payer,
    })
  }
  return payers
}

/**
 * Parse GET /console/pass HTML into structured Pass plan and quota info.
 */
export function parsePassHtml(html, { now = new Date() } = {}) {
  const src = String(html ?? '')
  const orgMatch = /\/console\/pass\/status\?org=([a-f0-9-]+)/i.exec(src)
  const orgId = orgMatch ? orgMatch[1] : ''
  const payers = parsePassPayersHtml(src)

  const usedMatch = /<div\b[^>]*class="[^"]*\bps-used\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(src)
  if (!usedMatch) {
    return {
      active: false,
      orgId,
      payers,
      facts: [],
    }
  }

  const usedText = stripTags(usedMatch[1])
  const barLabelMatch = /class="[^"]*\bps-bar\b[^"]*"[^>]*aria-label="([^"]+)"/i.exec(src)
  const barPctMatch = barLabelMatch ? /(\d+(?:\.\d+)?)\s*%/.exec(barLabelMatch[1]) : null
  const barPercent = barPctMatch ? Number(barPctMatch[1]) : undefined

  let underOneCent = false
  let usedAmount
  let limitAmount
  const underMatch = /\bunder\s+\$([\d,]+(?:\.\d+)?)\s+of\s+\$([\d,]+(?:\.\d+)?)\s+used\b/i.exec(usedText)
  const exactMatch = /\$([\d,]+(?:\.\d+)?)\s+of\s+\$([\d,]+(?:\.\d+)?)\s+used\b/i.exec(usedText)
  if (underMatch) {
    underOneCent = true
    usedAmount = 0
    limitAmount = parseMoney(underMatch[2])
  } else if (exactMatch) {
    usedAmount = parseMoney(exactMatch[1])
    limitAmount = parseMoney(exactMatch[2])
  }

  const tierMatch = /<div\b[^>]*class="[^"]*\bps-tier\s+on\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/i.exec(src)
    || /<div\b[^>]*class="[^"]*\bps-tier\s+on\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(src)
  const tierHtml = tierMatch ? tierMatch[1] : ''
  const tierNameMatch = /<span\b[^>]*class="[^"]*\bps-tier-name\b[^"]*"[^>]*>[\s\S]*?<b>([\s\S]*?)<\/b>(?:[\s\S]*?<span>([\s\S]*?)<\/span>)?/i.exec(tierHtml)
  const tierPriceMatch = /<span\b[^>]*class="[^"]*\bps-tier-price\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(tierHtml)
  const plan = tierNameMatch ? stripTags(tierNameMatch[1]) : 'Pass'
  const tierAllowanceText = tierNameMatch?.[2] ? stripTags(tierNameMatch[2]) : ''
  if (limitAmount === undefined && tierAllowanceText) {
    const m = /\$([\d,]+(?:\.\d+)?)/.exec(tierAllowanceText)
    if (m) limitAmount = parseMoney(m[1])
  }
  const priceText = tierPriceMatch ? stripTags(tierPriceMatch[1]) : ''

  let usedPercent
  if (usedAmount !== undefined && limitAmount !== undefined && limitAmount > 0) {
    usedPercent = Math.round((usedAmount / limitAmount) * 10000) / 100
  } else if (barPercent !== undefined) {
    usedPercent = barPercent
  }

  const factsBlockMatch = /<div\b[^>]*class="[^"]*\bps-facts\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(src)
  const facts = factsBlockMatch
    ? [...factsBlockMatch[1].matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)].map((m) => stripTags(m[1])).filter(Boolean)
    : []

  let openNowAmount
  let openNowNote
  let renewsText
  let renewsAt
  let renew
  for (const fact of facts) {
    const openMatch = /\$([\d,]+(?:\.\d+)?)\s+is\s+open\s+now/i.exec(fact)
    if (openMatch) {
      openNowAmount = parseMoney(openMatch[1])
      openNowNote = fact
    }
    if (/\brenews\b/i.test(fact)) {
      renewsText = fact
      renewsAt = parseRenewalDate(fact, now)
      renew = 'auto'
    } else if (/\b(?:ends|cancels|expires)\b/i.test(fact)) {
      renewsText = fact
      renewsAt = parseRenewalDate(fact, now)
      renew = 'off'
    }
  }

  const paygMatch = /role="switch"[^>]*aria-checked="(true|false)"[^>]*aria-label="Pay as you go"/i.exec(src)
    || /aria-label="Pay as you go"[^>]*aria-checked="(true|false)"/i.exec(src)
  const payAsYouGo = paygMatch ? paygMatch[1] === 'true' : undefined

  return {
    active: true,
    orgId,
    plan,
    priceText,
    usedText,
    underOneCent,
    usedAmount,
    limitAmount,
    usedPercent,
    barPercent,
    openNowAmount,
    openNowNote,
    renewsText,
    renewsAt,
    renew,
    payAsYouGo,
    facts,
    payers,
  }
}

export async function fetchMe({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
}) {
  const res = await fetchWithRetry(`${consoleBase}/api/me`, {
    jar,
    consoleBase,
    fetchImpl,
    method: 'GET',
    headers: { accept: 'application/json' },
    referer: `${consoleBase}/console/pass`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isCloudflareChallenge(res, text)) {
    throw new Error('RouterPlus returned a Cloudflare verification challenge.')
  }
  if (res.status === 401) throw new SessionExpiredError()
  if (!res.ok) throw new Error(`GET /api/me failed (${res.status})`)
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error('GET /api/me returned invalid JSON')
  }
  if (!data?.email) throw new SessionExpiredError('RouterPlus session is not signed in.')
  return data
}

export async function fetchPassPage({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
  now = new Date(),
}) {
  const html = await fetchConsoleText(`${consoleBase}/console/pass`, {
    jar,
    consoleBase,
    fetchImpl,
    userAgent,
    signal,
  })
  return parsePassHtml(html, { now })
}

export async function fetchKeysList({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
}) {
  const html = await fetchConsoleText(`${consoleBase}/console/keys`, {
    jar,
    consoleBase,
    fetchImpl,
    userAgent,
    signal,
  })
  return parseKeysHtml(html)
}

export async function copyExistingKey({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  keyId,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
}) {
  const res = await consoleFetch(`${consoleBase}/console/keys/copy`, {
    jar,
    consoleBase,
    fetchImpl,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ key_id: keyId }),
    referer: `${consoleBase}/console/keys`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isLoginRedirect(res, text)) throw new SessionExpiredError()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    return { ok: false, status: res.status, error: 'Non-JSON response from /console/keys/copy' }
  }
  if (!res.ok || !data?.key) {
    return {
      ok: false,
      status: res.status,
      error: safeErrorText(data?.error, `Failed to copy key (${res.status})`),
    }
  }
  return { ok: true, keyId: data.key_id || keyId, key: data.key }
}

export async function createVirtualKey({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  name = DEFAULT_KEY_NAME,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
}) {
  const res = await consoleFetch(`${consoleBase}/console/keys`, {
    jar,
    consoleBase,
    fetchImpl,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ name }),
    referer: `${consoleBase}/console/pass`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isLoginRedirect(res, text)) throw new SessionExpiredError()
  if (isCloudflareChallenge(res, text)) {
    throw new Error('RouterPlus returned a Cloudflare verification challenge while creating a key.')
  }
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`POST /console/keys returned non-JSON response (${res.status})`)
  }
  if (!res.ok || !data?.key) {
    throw new Error(safeErrorText(data?.error, `Failed to create RouterPlus Pass key (${res.status})`))
  }
  return {
    keyId: data.key_id || '',
    name: data.name || name,
    keyPrefix: data.key_prefix || data.key.slice(0, 12),
    key: data.key,
    copyable: Boolean(data.copyable),
  }
}

export async function disableVirtualKey({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  keyId,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
}) {
  const res = await consoleFetch(`${consoleBase}/console/keys/disable`, {
    jar,
    consoleBase,
    fetchImpl,
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: `key_id=${encodeURIComponent(keyId)}`,
    referer: `${consoleBase}/console/keys`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isLoginRedirect(res, text)) throw new SessionExpiredError()
  if (!res.ok && !(res.status >= 300 && res.status < 400)) {
    throw new Error(`Failed to disable key (${res.status})`)
  }
  return { ok: true, status: res.status }
}

/**
 * Find an active key named `keyName` (default "RouterPlus Pass") and copy it
 * via /console/keys/copy. If none exists (or none is copyable), create one.
 * Prefers keys set to "Pass first" over "Credit only" when /console/pass lists them.
 */
export async function ensurePassKey({
  consoleBase = DEFAULT_CONSOLE_BASE,
  jar,
  keyName = DEFAULT_KEY_NAME,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
  createIfMissing = true,
  payers,
}) {
  const keys = await fetchKeysList({ consoleBase, jar, fetchImpl, userAgent, signal })
  let payerRows = payers
  if (!payerRows) {
    try {
      const pass = await fetchPassPage({ consoleBase, jar, fetchImpl, userAgent, signal })
      payerRows = pass.payers
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error
      payerRows = []
    }
  }
  const payerById = new Map()
  for (const row of payerRows || []) {
    if (row.keyId) payerById.set(row.keyId, row.payer)
  }

  const target = String(keyName).trim().toLowerCase()
  const candidates = keys
    .map((k, index) => ({
      ...k,
      index,
      payer: payerById.get(k.keyId) || 'unknown',
    }))
    .filter((k) => k.active && k.copyable && k.keyId && k.name.trim().toLowerCase() === target)
    .sort((a, b) => {
      // Prefer "Pass first", then unknown, then "Credit only"; tie-break newest (higher table index).
      const rank = (p) => (p === 'pass' ? 0 : p === 'unknown' ? 1 : 2)
      const diff = rank(a.payer) - rank(b.payer)
      return diff !== 0 ? diff : b.index - a.index
    })

  for (const candidate of candidates) {
    const copied = await copyExistingKey({
      consoleBase,
      jar,
      keyId: candidate.keyId,
      fetchImpl,
      userAgent,
      signal,
    })
    if (copied.ok && copied.key) {
      return {
        key: copied.key,
        keyId: copied.keyId,
        keyPrefix: candidate.prefix || copied.key.slice(0, 12),
        name: candidate.name,
        payer: candidate.payer,
        created: false,
      }
    }
  }

  if (!createIfMissing) return null

  const created = await createVirtualKey({
    consoleBase,
    jar,
    name: keyName,
    fetchImpl,
    userAgent,
    signal,
  })
  return {
    key: created.key,
    keyId: created.keyId,
    keyPrefix: created.keyPrefix,
    name: created.name,
    payer: 'pass',
    copyable: created.copyable,
    created: true,
  }
}

export async function fetchApiUsage({
  apiBase,
  apiKey,
  fetchImpl = globalThis.fetch,
  userAgent,
  signal,
}) {
  const origin = apiOriginOf(apiBase)
  const headers = new Headers({
    accept: 'application/json',
    authorization: `Bearer ${apiKey}`,
  })
  if (userAgent) headers.set('user-agent', userAgent)
  const res = await fetchImpl(`${origin}/v1/usage`, {
    headers,
    signal,
  })
  if (!res.ok) {
    return { status: res.status, data: null }
  }
  const data = await res.json().catch(() => null)
  return { status: res.status, data }
}

const fmtUsd = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/**
 * Map parsed /console/pass + /api/me (or fallback /v1/usage) into Magpie's
 * auth.usage() shape.
 */
export function toMagpieUsage({ pass, me, apiUsage, email, actions } = {}) {
  const windows = []
  const out = { windows }

  const user = me?.email || email || undefined
  if (user) out.user = user

  const creditRaw = me?.balance_usd ?? apiUsage?.balance_usd
  const creditBalance = creditRaw !== undefined ? Number(creditRaw) : NaN
  const hasCredit = Number.isFinite(creditBalance)
  if (hasCredit) out.balance = fmtUsd(creditBalance)

  if (pass?.active) {
    out.plan = pass.plan || 'Pass'
    if (pass.renewsAt) out.until = pass.renewsAt
    if (pass.renew) out.renew = pass.renew

    const hasCounts = !pass.underOneCent
      && pass.usedAmount !== undefined
      && pass.limitAmount !== undefined
      && pass.limitAmount > 0
    const usedLabel = pass.underOneCent
      ? 'Under $0.01'
      : (pass.usedAmount !== undefined ? fmtUsd(pass.usedAmount) : '')
    const limitLabel = pass.limitAmount !== undefined ? fmtUsd(pass.limitAmount) : ''
    let display = ''
    if (usedLabel && limitLabel) display = `${usedLabel} / ${limitLabel}`
    else if (pass.usedText) display = pass.usedText
    if (pass.openNowAmount !== undefined && pass.openNowAmount > 0) {
      display = display ? `${display} · ${fmtUsd(pass.openNowAmount)} open now` : `${fmtUsd(pass.openNowAmount)} open now`
    }

    const win = {
      name: pass.plan ? `RouterPlus ${pass.plan}` : 'RouterPlus Pass',
      span: 30 * 86_400,
      ...(display ? { display } : {}),
    }
    if (pass.usedPercent !== undefined) win.used = pass.usedPercent
    if (hasCounts) {
      win.amount = pass.usedAmount
      win.limit = pass.limitAmount
      win.unit = 'USD'
    }
    if (pass.renewsAt) win.resetsAt = pass.renewsAt
    if (pass.openNowAmount !== undefined && pass.openNowAmount > 0 && pass.limitAmount > 0) {
      win.marker = Math.min(100, Math.round((pass.openNowAmount / pass.limitAmount) * 1000) / 10)
    }
    windows.push(win)
  }

  if (hasCredit) {
    windows.push({
      name: 'Prepaid credits',
      balance: creditBalance,
      balanceText: fmtUsd(creditBalance),
      unit: 'USD',
      aside: true,
    })
  }

  if (Array.isArray(actions) && actions.length > 0) {
    out.actions = actions
  }

  if (pass && !pass.active) {
    out.plan = 'No active Pass'
    out.error = 'No active RouterPlus Pass found on this account'
  }

  return out
}
