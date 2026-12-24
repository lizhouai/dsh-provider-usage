/**
 * End-to-end adapter tests for the Mistral route (`src/index.ts`): the
 * service, the wire adapter, URL building, error detail extraction and the
 * parser together.
 *
 * Pin down the contract the panel observes:
 * - one poll makes a single GET to `/v1/billing/budget` (whether the route's
 *   `baseURL` ends with `/v1` or not) — no unused `/subscription` round trip;
 * - empty budgets (`{}` or `included: false`) map to `no-subscription`;
 * - non-JSON / non-object HTTP 200 replies map to a visible `error` rather
 *   than falsely claiming the subscription expired;
 * - HTTP 401 `{"detail": "..."}` surfaces the upstream detail in the card.
 *
 * Run with `pnpm test` (Node's built-in test runner, TypeScript stripped).
 */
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

/** Mount the plugin on a minimal host with one Mistral route and a stubbed response. */
async function listMistral(responder, baseURL) {
  const fetchCalls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), headers: init?.headers })
    return responder(String(url))
  }
  try {
    const ctx = new Context()
    ctx.provide('llm', {
      listProviders: () => [{ id: 'mistral', name: 'Mistral' }],
      listConfigurableProviders: () => [],
    })
    ctx.provide('settings', {
      get: async (ns) =>
        ns === 'llm-pi-ai' && baseURL !== undefined
          ? { providers: { mistral: { baseURL } } }
          : undefined,
    })
    ctx.provide('credentials', {
      readRecord: async () => undefined,
      modifyRecord: async () => undefined,
      resolve: async () => ({ value: 'sk-mistral-test' }),
    })
    ctx.provide('logger', { warn: () => {} })
    apply(ctx, CONFIG)
    const result = await ctx.usage.list()
    return { providers: result.providers, fetchCalls }
  } finally {
    globalThis.fetch = originalFetch
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('auto-detected Mistral queries /v1/billing/budget once and renders API + Vibe windows', async () => {
  const { providers, fetchCalls } = await listMistral(() =>
    jsonResponse({
      vibe_budget: { usage_percentage: 6.02, initial_budget: 150, reset_at: '2026-12-01T00:00:00Z' },
      api_budget: { usage_percentage: 0, initial_budget: 15, reset_at: '2026-12-01T00:00:00Z' },
    }),
  )
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, 'https://api.mistral.ai/v1/billing/budget')

  const [mistral] = providers
  assert.equal(mistral.id, 'mistral')
  assert.equal(mistral.status, 'ok')
  assert.equal(mistral.kind, 'usage')
  assert.deepEqual(
    mistral.usages.map((row) => row.label),
    ['API · Month', 'Vibe · Month'],
  )
})

test('a baseURL already ending in /v1 does not duplicate /v1 in the billing URL', async () => {
  const { providers, fetchCalls } = await listMistral(
    () =>
      jsonResponse({
        api_budget: { included: true, usage_percentage: 42.5, reset_at: '2027-02-01T00:00:00Z' },
      }),
    'https://api.mistral.ai/v1/',
  )
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, 'https://api.mistral.ai/v1/billing/budget')

  const [mistral] = providers
  assert.equal(mistral.status, 'ok')
  assert.equal(mistral.usages.length, 1)
  assert.equal(mistral.usages[0].limit, 100)
  assert.equal(mistral.usages[0].percent, 42.5)
})

test('empty or excluded budgets reach the panel as `no-subscription`', async () => {
  for (const body of [{}, { api_budget: { included: false }, vibe_budget: { included: false } }]) {
    const { providers } = await listMistral(() => jsonResponse(body))
    const [mistral] = providers
    assert.equal(mistral.status, 'no-subscription')
    assert.equal(mistral.message, null)
    assert.equal(mistral.usages, null)
  }
})

test('non-JSON or non-object 200 responses surface as `error`, never `no-subscription`', async () => {
  const html = await listMistral(() => new Response('<html>gateway error</html>', { status: 200 }))
  assert.equal(html.providers[0].status, 'error')
  assert.match(String(html.providers[0].message), /unexpected billing response/)

  const arr = await listMistral(() => jsonResponse([]))
  assert.equal(arr.providers[0].status, 'error')
  assert.match(String(arr.providers[0].message), /unexpected billing response/)
})

test('HTTP 401 `detail` from Mistral surfaces in the error message', async () => {
  const { providers } = await listMistral(() => jsonResponse({ detail: 'Invalid API Key' }, 401))
  const [mistral] = providers
  assert.equal(mistral.status, 'error')
  assert.equal(mistral.message, 'HTTP 401: Invalid API Key')
})
