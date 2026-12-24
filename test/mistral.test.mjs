/**
 * Regression tests for the Mistral billing parser (`src/mistral.ts`).
 *
 * The endpoint facts these pin down, none of which the panel shows directly:
 *
 * - **`usage_percentage` is a percentage of `initial_budget`**, not an amount.
 *   Reading it as money would report `6.03` spent against a `$150` allowance.
 * - **Both budgets are the organization's, and either may be absent.** A key on
 *   a plan with no API allowance gets no `api_budget` block (or one with
 *   `initial_budget: 0` / `included: false`), and that is "not on this plan",
 *   never "0% of $0".
 * - **`included` supersedes `initial_budget` ahead of BILL-1927 (2027-01-15).**
 *   Once `initial_budget` disappears, a block with `included: true` must still
 *   render as a percentage window (`limit: 100`) instead of vanishing into
 *   `no-subscription` or dropping into the panel's monetary `limit === null`
 *   branch.
 *
 * Run with `pnpm test` (Node's built-in test runner, TypeScript stripped).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  budgetRow,
  normalizeBudgetDetail,
  parseMistralBudget,
  parseMistralUsage,
} from '../src/mistral.ts'

/** The shape `GET /v1/billing/budget` answered for a Student (EDU) account. */
const EDU_BUDGET = {
  vibe_budget: {
    usage_percentage: 6.021812316,
    initial_budget: 150.0,
    currency: 'USD',
    reset_at: '2026-12-01T00:00:00Z',
    payg_enabled: false,
  },
  api_budget: {
    usage_percentage: 0.0,
    initial_budget: 15.0,
    currency: 'USD',
    reset_at: '2026-12-01T00:00:00Z',
    payg_enabled: false,
  },
  usage_percentage: 0.0,
  initial_budget: 15.0,
  currency: 'USD',
  reset_at: '2026-12-01T00:00:00Z',
}

test('usage_percentage is a percentage of initial_budget, not an amount', () => {
  const usages = parseMistralUsage(EDU_BUDGET)
  const vibe = usages.find((row) => row.label === 'Vibe · Month')
  assert.ok(vibe !== undefined)
  assert.equal(vibe.limit, 150)
  assert.ok(Math.abs(vibe.percent - 6.021812316) < 1e-9, `percent was ${vibe.percent}`)
  assert.ok(Math.abs(vibe.used - 9.03) < 1e-9, `used was ${vibe.used}`)
  assert.ok(Math.abs(vibe.remaining - 140.97) < 1e-9, `remaining was ${vibe.remaining}`)
  assert.equal(vibe.resetAt, '2026-12-01T00:00:00.000Z')
})

test('both organization budgets are listed, API first, from one key', () => {
  const usages = parseMistralUsage(EDU_BUDGET)
  assert.deepEqual(
    usages.map((row) => row.label),
    ['API · Month', 'Vibe · Month'],
  )
  const api = usages[0]
  assert.equal(api.limit, 15)
  assert.equal(api.percent, 0)
  assert.equal(api.used, 0)
})

test('an absent or zero API budget is not a 0/0 window', () => {
  const withoutApi = parseMistralUsage({ vibe_budget: EDU_BUDGET.vibe_budget })
  assert.deepEqual(
    withoutApi.map((row) => row.label),
    ['Vibe · Month'],
  )

  const zeroApi = parseMistralUsage({
    vibe_budget: EDU_BUDGET.vibe_budget,
    api_budget: { ...EDU_BUDGET.api_budget, initial_budget: 0 },
  })
  assert.deepEqual(
    zeroApi.map((row) => row.label),
    ['Vibe · Month'],
  )
})

test('a key with only an API allowance renders one row', () => {
  const usages = parseMistralUsage({
    api_budget: { usage_percentage: 40, initial_budget: 50, currency: 'EUR', reset_at: '2026-12-01T00:00:00Z' },
  })
  assert.deepEqual(
    usages.map((row) => row.label),
    ['API · Month'],
  )
  assert.equal(usages[0].percent, 40)
  assert.equal(usages[0].limit, 50)
  assert.equal(usages[0].used, 20)
  assert.equal(usages[0].remaining, 30)
})

test('post-BILL-1927 payloads with `included: true` and no `initial_budget` render percentage windows', () => {
  const usages = parseMistralUsage({
    api_budget: { included: true, usage_percentage: 12.5, reset_at: '2027-02-01T00:00:00Z' },
    vibe_budget: { included: true, usage_percentage: 42.5, reset_at: '2027-02-01T00:00:00Z', payg_enabled: false },
  })
  assert.deepEqual(
    usages.map((row) => row.label),
    ['API · Month', 'Vibe · Month'],
  )
  assert.deepEqual(usages[0], {
    label: 'API · Month',
    used: 12.5,
    limit: 100,
    remaining: 87.5,
    percent: 12.5,
    resetAt: '2027-02-01T00:00:00.000Z',
  })
  assert.deepEqual(usages[1], {
    label: 'Vibe · Month',
    used: 42.5,
    limit: 100,
    remaining: 57.5,
    percent: 42.5,
    resetAt: '2027-02-01T00:00:00.000Z',
  })
})

test('`included: false` suppresses the block even if `initial_budget` is positive', () => {
  const usages = parseMistralUsage({
    api_budget: { included: false, initial_budget: 15, usage_percentage: 0 },
    vibe_budget: { included: true, initial_budget: 0, usage_percentage: 25 },
  })
  assert.deepEqual(
    usages.map((row) => row.label),
    ['Vibe · Month'],
  )
  // `included: true` with `initial_budget: 0` still falls back to percentage scale.
  assert.equal(usages[0].limit, 100)
  assert.equal(usages[0].percent, 25)
  assert.equal(usages[0].remaining, 75)
})

test('an overdrawn budget clamps the bar but keeps the amount honest', () => {
  const row = budgetRow(
    { usagePercentage: 137.5, included: null, initialBudget: 150, currency: 'USD', resetAt: null, paygEnabled: true },
    'Vibe · Month',
  )
  assert.equal(row.percent, 100)
  assert.equal(row.remaining, 0)
  assert.ok(Math.abs(row.used - 206.25) < 1e-9, `used was ${row.used}`)

  const pctRow = budgetRow(
    { usagePercentage: 137.5, included: true, initialBudget: null, currency: null, resetAt: null, paygEnabled: true },
    'Vibe · Month',
  )
  assert.equal(pctRow.percent, 100)
  assert.equal(pctRow.limit, 100)
  assert.equal(pctRow.used, 137.5)
  assert.equal(pctRow.remaining, 0)
})

test('no budget at all yields no rows, so the service reports no-subscription', () => {
  assert.deepEqual(parseMistralUsage({}), [])
  assert.deepEqual(parseMistralUsage(null), [])
  assert.deepEqual(parseMistralUsage([]), [])
  // The endpoint's flat top-level copy of api_budget is not a budget block.
  assert.deepEqual(parseMistralUsage({ usage_percentage: 0, initial_budget: 15 }), [])
})

test('a string-typed reset date is normalised, garbage is dropped', () => {
  const detail = normalizeBudgetDetail({
    usage_percentage: 1,
    initial_budget: 10,
    currency: 'USD',
    reset_at: '2026-12-01T00:00:00Z',
  })
  assert.equal(detail?.resetAt, '2026-12-01T00:00:00.000Z')

  const bad = normalizeBudgetDetail({
    usage_percentage: 1,
    initial_budget: 10,
    currency: 'USD',
    reset_at: 'not-a-date',
  })
  assert.equal(bad?.resetAt, null)
  assert.equal(normalizeBudgetDetail([]), null)
})

test('missing numeric fields default rather than crash', () => {
  const detail = normalizeBudgetDetail({ initial_budget: 10 })
  assert.ok(detail !== null)
  assert.equal(detail.usagePercentage, null)
  assert.equal(detail.currency, null)
  assert.equal(detail.paygEnabled, null)

  const block = parseMistralBudget({ vibe_budget: { initial_budget: 10 } }).vibe
  assert.ok(block !== null)
  const row = budgetRow(block, 'Vibe · Month')
  assert.equal(row.percent, 0)
  assert.equal(row.used, 0)
})
