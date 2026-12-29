import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ensurePassKey,
  parseKeysHtml,
  parsePassHtml,
  parsePassPayersHtml,
  parseRenewalDate,
  toMagpieUsage,
} from '../src/console.mjs'

const SAMPLE_KEYS_HTML = `
<div class="kx-table" role="table">
  <div class="kx-head" role="rowgroup"><div class="kx-tr" role="row"><span role="columnheader">Name</span></div></div>
  <div class="kx-body" role="rowgroup">
    <div class="kx-tr" role="row">
      <div role="cell"><div class="kx-n"><span class="nm">first key</span></div><div class="kx-sub">created Dec 28 · 20 RPM · service key</div></div>
      <div role="cell" class="kx-pre"><span>tm_vk_aaaaaa…</span><form method="post" action="/console/keys/copy"><input type="hidden" name="key_id" value="id-first"><button class="kx-cp" data-key-copy="id-first"></button></form></div>
      <div role="cell"><span class="pill live"><span class="d"></span>active</span></div>
    </div>
    <div class="kx-tr" role="row">
      <div role="cell"><div class="kx-n"><span class="nm">RouterPlus Pass</span></div><div class="kx-sub">created Dec 29 · 300 RPM · yours</div></div>
      <div role="cell" class="kx-pre"><span>tm_vk_bbbbbb…</span><form method="post" action="/console/keys/copy"><input type="hidden" name="key_id" value="id-pass-1"><button class="kx-cp" data-key-copy="id-pass-1"></button></form></div>
      <div role="cell"><span class="pill live"><span class="d"></span>active</span></div>
    </div>
    <div class="kx-tr off" role="row">
      <div role="cell"><div class="kx-n"><span class="nm">RouterPlus Pass</span></div><div class="kx-sub">created Dec 29 · 300 RPM · yours</div></div>
      <div role="cell" class="kx-pre"><span>tm_vk_cccccc…</span></div>
      <div role="cell"><span class="pill down"><span class="d"></span>disabled</span></div>
      <div role="cell" class="kx-acts"><a class="btn xs" data-open="kx-cap" data-key="id-disabled">Set cap</a></div>
    </div>
    <div class="kx-tr" role="row">
      <div role="cell"><div class="kx-n"><span class="nm">RouterPlus Pass</span></div><div class="kx-sub">created Oct 01 · shown once</div></div>
      <div role="cell" class="kx-pre"><span>tm_vk_dddddd…</span></div>
      <div role="cell"><span class="pill live"><span class="d"></span>active</span></div>
      <div role="cell" class="kx-acts"><a class="btn xs" data-open="kx-cap" data-key="id-once">Set cap</a></div>
    </div>
  </div>
</div>
`

const SAMPLE_PASS_HTML = `
<div class="ps-card">
  <h2>RouterPlus Pass</h2>
  <div class="ps-used">Under $0.01 <small>of $125 used</small></div>
  <div class="ps-bar" role="img" aria-label="0% used"><i style="clip-path:inset(0 98.5% 0 0)"></i></div>
  <div class="ps-facts">
    <span>$25 is open now, the rest in 24 hours</span>
    <span>Renews January 29 for $5</span>
    <span>Card ending 6286</span>
  </div>
  <div class="ps-row ps-credit">
    <form method="post" action="/console/pass/pay-as-you-go">
      <button class="ps-switch" type="submit" role="switch" aria-checked="true" aria-label="Pay as you go"></button>
    </form>
  </div>
</div>
<div class="tablewrap ps-keys">
  <table>
    <tbody>
      <tr>
        <td>RouterPlus Pass <span class="muted">tm_vk_bbbbbb</span></td>
        <td>Pass first</td>
        <td><form action="/console/pass/key"><input type="hidden" name="key_id" value="id-pass-1"><input type="hidden" name="payer" value="credit"></form></td>
      </tr>
      <tr>
        <td>first key <span class="muted">tm_vk_aaaaaa</span></td>
        <td>Credit only</td>
        <td><form action="/console/pass/key"><input type="hidden" name="key_id" value="id-first"><input type="hidden" name="payer" value="pass"></form></td>
      </tr>
    </tbody>
  </table>
</div>
<div class="ps-tiers">
  <div class="ps-tier on"><div class="ps-tier-row"><span class="ps-tier-name"><b>Pass</b><span>$125 of usage</span></span><span class="ps-tier-price">$5 a month</span></div></div>
</div>
<script>fetch("/console/pass/status?org=e512e0a2-e185-4d2d-b34f-2f6faa9d70c6")</script>
`

test('parseKeysHtml distinguishes active, disabled, and non-copyable keys', () => {
  const keys = parseKeysHtml(SAMPLE_KEYS_HTML)
  assert.equal(keys.length, 4)
  assert.deepEqual(
    keys.map((k) => ({ name: k.name, keyId: k.keyId, active: k.active, copyable: k.copyable, prefix: k.prefix })),
    [
      { name: 'first key', keyId: 'id-first', active: true, copyable: true, prefix: 'tm_vk_aaaaaa' },
      { name: 'RouterPlus Pass', keyId: 'id-pass-1', active: true, copyable: true, prefix: 'tm_vk_bbbbbb' },
      { name: 'RouterPlus Pass', keyId: 'id-disabled', active: false, copyable: false, prefix: 'tm_vk_cccccc' },
      { name: 'RouterPlus Pass', keyId: 'id-once', active: true, copyable: false, prefix: 'tm_vk_dddddd' },
    ],
  )
})

test('parseRenewalDate handles year rollover cleanly', () => {
  const now = new Date('2026-12-29T02:00:00Z')
  assert.equal(parseRenewalDate('Renews January 29 for $5', now), '2027-01-29T00:00:00.000Z')
  assert.equal(parseRenewalDate('Ends December 31', now), '2026-12-31T00:00:00.000Z')
  assert.equal(parseRenewalDate('Renews May 10, 2027', now), '2027-05-10T00:00:00.000Z')
})

test('parsePassHtml parses Under $0.01, burst marker, renewal, orgId, and payers', () => {
  const now = new Date('2026-12-29T02:00:00Z')
  const parsed = parsePassHtml(SAMPLE_PASS_HTML, { now })
  assert.equal(parsed.active, true)
  assert.equal(parsed.plan, 'Pass')
  assert.equal(parsed.priceText, '$5 a month')
  assert.equal(parsed.underOneCent, true)
  assert.equal(parsed.usedAmount, 0)
  assert.equal(parsed.limitAmount, 125)
  assert.equal(parsed.usedPercent, 0)
  assert.equal(parsed.openNowAmount, 25)
  assert.equal(parsed.renew, 'auto')
  assert.equal(parsed.renewsAt, '2027-01-29T00:00:00.000Z')
  assert.equal(parsed.payAsYouGo, true)
  assert.equal(parsed.orgId, 'e512e0a2-e185-4d2d-b34f-2f6faa9d70c6')
  assert.deepEqual(parsed.payers, [
    { keyId: 'id-pass-1', name: 'RouterPlus Pass', prefix: 'tm_vk_bbbbbb', payer: 'pass' },
    { keyId: 'id-first', name: 'first key', prefix: 'tm_vk_aaaaaa', payer: 'credit' },
  ])

  const usage = toMagpieUsage({ pass: parsed, me: { email: 'user@example.com', balance_usd: '0.00' } })
  assert.equal(usage.plan, 'Pass')
  assert.equal(usage.user, 'user@example.com')
  assert.equal(usage.balance, '$0.00')
  assert.equal(usage.renew, 'auto')
  assert.equal(usage.until, '2027-01-29T00:00:00.000Z')
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].display, 'Under $0.01 / $125.00 · $25.00 open now')
  assert.equal(usage.windows[0].amount, undefined)
  assert.equal(usage.windows[0].limit, undefined)
  assert.equal(usage.windows[0].used, 0)
  assert.equal(usage.windows[0].marker, 20)
  assert.equal(usage.windows[1].name, 'Prepaid credits')
  assert.equal(usage.windows[1].aside, true)
})

test('parsePassHtml parses comma-separated Pass Max amounts and canceled status', () => {
  const html = `
    <div class="ps-used">$342.75 <small>of $1,500 used</small></div>
    <div class="ps-bar" aria-label="23% used"></div>
    <div class="ps-facts"><span>Ends March 5</span></div>
    <div class="ps-tier on"><span class="ps-tier-name"><b>Pass Max</b><span>$1,500 of usage</span></span><span class="ps-tier-price">$50 a month</span></div>
  `
  const parsed = parsePassHtml(html, { now: new Date('2026-12-29T00:00:00Z') })
  assert.equal(parsed.usedAmount, 342.75)
  assert.equal(parsed.limitAmount, 1500)
  assert.equal(parsed.usedPercent, 22.85)
  assert.equal(parsed.renew, 'off')
  assert.equal(parsed.renewsAt, '2027-03-05T00:00:00.000Z')
  assert.equal(parsed.plan, 'Pass Max')
})

test('parsePassPayersHtml handles empty / missing table', () => {
  assert.deepEqual(parsePassPayersHtml('<div>No keys yet</div>'), [])
})

test('parsePassHtml detects inactive Pass accounts', () => {
  const parsed = parsePassHtml('<div><h1>Get RouterPlus Pass</h1></div>')
  assert.equal(parsed.active, false)
  const usage = toMagpieUsage({ pass: parsed, me: { email: 'user@example.com', balance_usd: '10.50' } })
  assert.equal(usage.plan, 'No active Pass')
  assert.match(usage.error, /No active RouterPlus Pass/i)
  assert.equal(usage.balance, '$10.50')
})

test('ensurePassKey reuses active copyable RouterPlus Pass key preferring Pass first', async () => {
  const calls = []
  const keysHtml = `
    <div class="kx-tr" role="row">
      <div class="kx-n"><span class="nm">RouterPlus Pass</span></div>
      <div class="kx-pre"><span>tm_vk_credit…</span><button data-key-copy="id-credit"></button></div>
      <span class="pill live">active</span>
    </div>
    <div class="kx-tr" role="row">
      <div class="kx-n"><span class="nm">RouterPlus Pass</span></div>
      <div class="kx-pre"><span>tm_vk_passok…</span><button data-key-copy="id-passok"></button></div>
      <span class="pill live">active</span>
    </div>
  `
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body })
    if (url.endsWith('/console/keys') && (!init.method || init.method === 'GET')) {
      return new Response(keysHtml, { status: 200 })
    }
    if (url.endsWith('/console/keys/copy')) {
      const payload = JSON.parse(init.body)
      return new Response(JSON.stringify({ key_id: payload.key_id, key: `tm_vk_full_${payload.key_id}` }), { status: 200 })
    }
    throw new Error(`Unexpected call: ${init.method} ${url}`)
  }

  const res = await ensurePassKey({
    fetchImpl: fakeFetch,
    payers: [
      { keyId: 'id-credit', payer: 'credit' },
      { keyId: 'id-passok', payer: 'pass' },
    ],
  })
  assert.equal(res.created, false)
  assert.equal(res.keyId, 'id-passok')
  assert.equal(res.key, 'tm_vk_full_id-passok')
  assert.equal(res.payer, 'pass')
  assert.equal(calls.some((c) => c.url.endsWith('/console/keys') && c.method === 'POST'), false)
})

test('ensurePassKey creates a new RouterPlus Pass key when missing, disabled, or uncopyable', async () => {
  const onlyDisabledAndOnce = `
    <div class="kx-tr off" role="row">
      <div class="kx-n"><span class="nm">RouterPlus Pass</span></div>
      <div class="kx-pre"><span>tm_vk_old…</span></div>
      <span class="pill down">disabled</span>
    </div>
    <div class="kx-tr" role="row">
      <div class="kx-n"><span class="nm">RouterPlus Pass</span></div>
      <div class="kx-pre"><span>tm_vk_once…</span></div>
      <span class="pill live">active</span>
    </div>
    <div class="kx-tr" role="row">
      <div class="kx-n"><span class="nm">first key</span></div>
      <div class="kx-pre"><span>tm_vk_first…</span><button data-key-copy="id-first"></button></div>
      <span class="pill live">active</span>
    </div>
  `
  let createdPayload
  const fakeFetch = async (url, init = {}) => {
    if (url.endsWith('/console/keys') && (!init.method || init.method === 'GET')) {
      return new Response(onlyDisabledAndOnce, { status: 200 })
    }
    if (url.endsWith('/console/pass')) {
      return new Response('<div class="ps-used">$0 of $125 used</div>', { status: 200 })
    }
    if (url.endsWith('/console/keys') && init.method === 'POST') {
      createdPayload = JSON.parse(init.body)
      return new Response(JSON.stringify({
        key_id: 'id-new',
        name: createdPayload.name,
        key_prefix: 'tm_vk_new123',
        key: 'tm_vk_new123_secret',
        copyable: true,
      }), { status: 201 })
    }
    throw new Error(`Unexpected call: ${init.method} ${url}`)
  }

  const res = await ensurePassKey({ fetchImpl: fakeFetch })
  assert.deepEqual(createdPayload, { name: 'RouterPlus Pass' })
  assert.equal(res.created, true)
  assert.equal(res.keyId, 'id-new')
  assert.equal(res.key, 'tm_vk_new123_secret')
})

test('ensurePassKey falls back to creating when /console/keys/copy fails', async () => {
  const fakeFetch = async (url, init = {}) => {
    if (url.endsWith('/console/keys') && (!init.method || init.method === 'GET')) {
      return new Response(SAMPLE_KEYS_HTML, { status: 200 })
    }
    if (url.endsWith('/console/pass')) {
      return new Response('<div class="ps-used">$0 of $125 used</div>', { status: 200 })
    }
    if (url.endsWith('/console/keys/copy')) {
      return new Response(JSON.stringify({ error: 'Key cannot be copied' }), { status: 403 })
    }
    if (url.endsWith('/console/keys') && init.method === 'POST') {
      return new Response(JSON.stringify({
        key_id: 'id-created-fallback',
        name: 'RouterPlus Pass',
        key_prefix: 'tm_vk_fb0000',
        key: 'tm_vk_fb0000_secret',
        copyable: true,
      }), { status: 201 })
    }
    throw new Error(`Unexpected call: ${init.method} ${url}`)
  }

  const res = await ensurePassKey({ fetchImpl: fakeFetch })
  assert.equal(res.created, true)
  assert.equal(res.keyId, 'id-created-fallback')
})
