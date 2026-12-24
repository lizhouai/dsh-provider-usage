/** Adapter regression tests through the real service with offline HTTP responses. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'

const CONFIG = {
  refreshSeconds: 60,
  balanceRedThreshold: 10,
  balanceYellowThreshold: 30,
  autoDetect: true,
  queryTimeoutMs: 5000,
  queryRetries: 0,
  queryRetryDelayMs: 1000,
  providers: [],
}

const BILLING = {
  windowLimits: { fiveHour: { used: 2, cap: 10 }, weekly: { used: 3, cap: 20 } },
  credits: { monthlyCredits: 50, purchasedCredits: 7, freeCredits: 3 },
}

const SUBSCRIPTION = {
  success: true,
  data: {
    planId: 'individual-goat',
    status: 'active',
    currentPeriodStart: '2026-10-01T00:00:00.000Z',
    currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  },
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

async function listProvider(t, route, reply) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), headers: init.headers })
    return reply(String(url))
  })
  const ctx = new Context()
  ctx.provide('llm', {
    listProviders: () => [{ id: route, name: route }],
    listConfigurableProviders: () => [],
  })
  ctx.provide('settings', { get: async () => undefined })
  ctx.provide('credentials', {
    readRecord: async () => undefined,
    modifyRecord: async () => undefined,
    resolve: async () => ({ value: 'test-provider-key' }),
  })
  ctx.provide('logger', { warn: () => {} })
  apply(ctx, CONFIG)
  const result = await ctx.usage.list()
  return { provider: result.providers[0], calls }
}

test('Command Code fetches credits, active period bounds, and period-scoped totalCost summary', async (t) => {
  const { provider, calls } = await listProvider(t, 'commandcode', (url) => {
    if (url.endsWith('/billing/credits')) return jsonResponse(BILLING)
    if (url.endsWith('/billing/subscriptions')) return jsonResponse(SUBSCRIPTION)
    return jsonResponse({ totalCost: 40, totalCount: 1200 })
  })
  assert.equal(provider.id, 'commandcode')
  assert.equal(provider.status, 'ok')
  assert.deepEqual(calls.map((call) => call.url), [
    'https://api.commandcode.ai/alpha/billing/credits',
    'https://api.commandcode.ai/alpha/billing/subscriptions',
    'https://api.commandcode.ai/alpha/usage/summary?since=2026-10-01T00%3A00%3A00.000Z',
  ])
  assert.ok(calls.every((call) => call.headers.authorization === 'Bearer test-provider-key'))
  assert.ok(calls.every((call) => /^dsh-provider-usage\//.test(call.headers['user-agent'])))
  assert.deepEqual(provider.usages.map((row) => row.label), ['5h limit', 'weekly', 'monthly credits'])
  assert.equal(provider.usages[2].used, 40)
  assert.equal(provider.usages[2].limit, 100)
  assert.equal(provider.usages[2].remaining, 60)
  assert.equal(provider.usages[2].percent, 40)
  assert.equal(provider.usages[2].resetAt, '2026-11-01T00:00:00.000Z')
})

for (const [name, subReply] of [
  ['HTTP 200 empty body', () => new Response('', { status: 200 })],
  ['HTTP 200 non-JSON body', () => new Response('<html>unavailable</html>', { status: 200 })],
  ['HTTP 500', () => new Response('unavailable', { status: 500 })],
  ['network failure', () => { throw new TypeError('fetch failed') }],
  ['success:false envelope', () => jsonResponse({ success: false })],
  ['canceled subscription', () => jsonResponse({ success: true, data: { ...SUBSCRIPTION.data, status: 'canceled' } })],
]) {
  test(`Command Code skips lifetime summary and preserves billing when subscriptions has ${name}`, async (t) => {
    const { provider, calls } = await listProvider(t, 'commandcode', (url) =>
      url.endsWith('/billing/credits') ? jsonResponse(BILLING) : subReply())
    assert.equal(provider.status, 'ok')
    assert.equal(provider.message, null)
    // Without currentPeriodStart, /alpha/usage/summary would return lifetime spend, so it is skipped.
    assert.deepEqual(calls.map((call) => call.url), [
      'https://api.commandcode.ai/alpha/billing/credits',
      'https://api.commandcode.ai/alpha/billing/subscriptions',
    ])
    assert.deepEqual(provider.usages.map((row) => row.label), ['5h limit', 'weekly', 'monthly credits'])
    assert.equal(provider.usages[2].remaining, 60)
    assert.equal(provider.usages[2].used, null)
    assert.equal(provider.usages[2].limit, null)
    assert.equal(provider.usages[2].resetAt, null)
  })
}

for (const [name, summary] of [
  ['HTTP 200 empty body', () => new Response('', { status: 200 })],
  ['HTTP 200 non-JSON body', () => new Response('<html>unavailable</html>', { status: 200 })],
  ['HTTP 500', () => new Response('unavailable', { status: 500 })],
  ['network failure', () => { throw new TypeError('fetch failed') }],
]) {
  test(`Command Code preserves billing and period reset when the optional summary has ${name}`, async (t) => {
    const { provider } = await listProvider(t, 'commandcode', (url) => {
      if (url.endsWith('/billing/credits')) return jsonResponse(BILLING)
      if (url.endsWith('/billing/subscriptions')) return jsonResponse(SUBSCRIPTION)
      return summary()
    })
    assert.equal(provider.status, 'ok')
    assert.equal(provider.message, null)
    assert.deepEqual(provider.usages.map((row) => row.label), ['5h limit', 'weekly', 'monthly credits'])
    assert.deepEqual(provider.usages.slice(0, 2).map((row) => row.remaining), [8, 17])
    assert.equal(provider.usages[2].remaining, 60)
    assert.equal(provider.usages[2].used, null)
    assert.equal(provider.usages[2].limit, null)
    assert.equal(provider.usages[2].resetAt, '2026-11-01T00:00:00.000Z')
  })
}

test('a pay-as-you-go Command Code key skips subscription/summary calls and shows `credits`', async (t) => {
  const { provider, calls } = await listProvider(t, 'commandcode', () =>
    jsonResponse({ credits: { purchasedCredits: 25, freeCredits: 5 } }))
  assert.equal(provider.status, 'ok')
  assert.equal(calls.length, 1)
  assert.deepEqual(provider.usages, [
    { label: 'credits', used: null, limit: null, remaining: 30, percent: null, resetAt: null },
  ])
})

test('a Command Code billing failure or non-JSON 200 remains a visible error and skips enrichment', async (t) => {
  const unauthorized = await listProvider(t, 'commandcode', () => new Response('', { status: 401 }))
  assert.equal(unauthorized.provider.status, 'error')
  assert.match(unauthorized.provider.message, /HTTP 401/)
  assert.equal(unauthorized.provider.usages, null)
  assert.equal(unauthorized.calls.length, 1)

  const html = await listProvider(t, 'commandcode', () => new Response('<html>blocked</html>', { status: 200 }))
  assert.equal(html.provider.status, 'error')
  assert.match(html.provider.message, /unexpected billing response/)
  assert.equal(html.calls.length, 1)
})

test('z.ai credit windows map unit 6 to weekly, preserve ordering, and use raw-key auth', async (t) => {
  const { provider, calls } = await listProvider(t, 'zai', () => jsonResponse({
    code: 200,
    msg: 'Operation successful',
    data: {
      limits: [
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 20, nextResetTime: 1793401200000 },
        { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 10, nextResetTime: 1793402200000 },
        { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99, nextResetTime: 1793491200000 },
      ],
    },
  }))
  assert.equal(provider.status, 'ok')
  assert.equal(calls[0].url, 'https://api.z.ai/api/monitor/usage/quota/limit')
  assert.equal(calls[0].headers.authorization, 'test-provider-key')
  assert.deepEqual(provider.usages.map(({ label, percent }) => [label, percent]), [
    ['5h limit', 10], ['weekly', 20],
  ])
})
