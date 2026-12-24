/**
 * Regression tests for Command Code billing and quota parsing.
 *
 * Verifies the live `/alpha` response contract:
 * - `/alpha/billing/credits`: `credits.{monthlyCredits,purchasedCredits,freeCredits}`
 *   are remaining balances; `windowLimits` may sit at root or under `credits`
 *   and `resetAt` may arrive as epoch ms, epoch seconds, or ISO-8601 strings;
 * - `/alpha/billing/subscriptions`: optional active period start/end;
 * - `/alpha/usage/summary`: optional period spend (`totalCost`, with fallback
 *   to `totalMonthlyCredits` / `totalCredits`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  hasCommandCodeMonthlyCredits,
  parseCommandCodeSubscription,
  parseCommandCodeUsage,
} from '../src/commandcode.ts'

const billing = {
  windowLimits: {
    fiveHour: { used: 2, cap: 10, resetAt: 1792670400 },
    weekly: { used: 3, cap: 20, resetAt: 1793275200000 },
  },
  credits: { monthlyCredits: 50, purchasedCredits: 7, freeCredits: 3 },
}

const subscription = {
  success: true,
  data: {
    planId: 'individual-goat',
    status: 'active',
    currentPeriodStart: '2026-10-01T00:00:00.000Z',
    currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  },
}

const expectedWindows = [
  { label: '5h limit', used: 2, limit: 10, remaining: 8, percent: 20, resetAt: '2026-10-22T12:00:00.000Z' },
  { label: 'weekly', used: 3, limit: 20, remaining: 17, percent: 15, resetAt: '2026-10-29T12:00:00.000Z' },
]

test('a missing summary from an HTTP-success empty/non-JSON response preserves billing rows', () => {
  const rows = parseCommandCodeUsage(billing, undefined)
  assert.deepEqual(rows.slice(0, 2), expectedWindows)
  assert.deepEqual(rows[2], {
    label: 'monthly credits', used: null, limit: null, remaining: 60, percent: null, resetAt: null,
  })
})

test('a failed or unusable summary preserves the known balance and period reset without inventing usage', () => {
  for (const summary of [null, {}, [], '', 'unavailable', false, 0, { totalCost: 'invalid' }, { totalCost: -5 }]) {
    const rows = parseCommandCodeUsage(billing, summary, subscription)
    assert.deepEqual(rows.slice(0, 2), expectedWindows)
    assert.deepEqual(rows[2], {
      label: 'monthly credits',
      used: null,
      limit: null,
      remaining: 60,
      percent: null,
      resetAt: '2026-11-01T00:00:00.000Z',
    })
  }
})

test('valid summary usage reads totalCost (with fallbacks) and attaches subscription periodEnd', () => {
  for (const summary of [{ totalCost: '40' }, { totalMonthlyCredits: 40 }, { totalCredits: '40' }]) {
    const rows = parseCommandCodeUsage(billing, summary, subscription)
    assert.deepEqual(rows.slice(0, 2), expectedWindows)
    assert.deepEqual(rows[2], {
      label: 'monthly credits',
      used: 40,
      limit: 100,
      remaining: 60,
      percent: 40,
      resetAt: '2026-11-01T00:00:00.000Z',
    })
  }
})

test('ISO-8601 window resetAt timestamps and nested credits.windowLimits are parsed cleanly', () => {
  const rows = parseCommandCodeUsage({
    credits: {
      monthlyCredits: 12.5,
      purchasedCredits: 3,
      freeCredits: 0.5,
      windowLimits: {
        limited: true,
        fiveHour: { used: 4, cap: 16, resetAt: '2026-09-12T18:00:00.000Z' },
        weekly: { used: 12, cap: 40, resetAt: '2026-09-16T00:00:00.000Z' },
      },
    },
  })
  assert.deepEqual(rows, [
    { label: '5h limit', used: 4, limit: 16, remaining: 12, percent: 25, resetAt: '2026-09-12T18:00:00.000Z' },
    { label: 'weekly', used: 12, limit: 40, remaining: 28, percent: 30, resetAt: '2026-09-16T00:00:00.000Z' },
    { label: 'monthly credits', used: null, limit: null, remaining: 16, percent: null, resetAt: null },
  ])
})

test('windowLimits.limited === false suppresses rolling windows while keeping the credits row', () => {
  const rows = parseCommandCodeUsage({
    windowLimits: {
      limited: false,
      fiveHour: { used: 1, cap: 10, resetAt: 1792670400000 },
    },
    credits: { monthlyCredits: 20 },
  })
  assert.deepEqual(rows, [
    { label: 'monthly credits', used: null, limit: null, remaining: 20, percent: null, resetAt: null },
  ])
})

test('pure pay-as-you-go credits without monthlyCredits emit a `credits` balance row', () => {
  const body = { credits: { purchasedCredits: 25, freeCredits: 5 } }
  assert.equal(hasCommandCodeMonthlyCredits(body), false)
  assert.deepEqual(parseCommandCodeUsage(body), [
    { label: 'credits', used: null, limit: null, remaining: 30, percent: null, resetAt: null },
  ])
})

test('parseCommandCodeSubscription ignores unsuccessful or canceled subscriptions', () => {
  assert.deepEqual(parseCommandCodeSubscription(subscription), {
    periodStart: '2026-10-01T00:00:00.000Z',
    periodEnd: '2026-11-01T00:00:00.000Z',
  })
  for (const bad of [
    null,
    undefined,
    [],
    { success: false, data: subscription.data },
    { success: true, data: { ...subscription.data, status: 'canceled' } },
    { success: true, data: { ...subscription.data, status: 'incomplete_expired' } },
  ]) {
    assert.deepEqual(parseCommandCodeSubscription(bad), { periodStart: null, periodEnd: null })
  }
})

test('zero remaining credits are kept without dividing by a zero limit', () => {
  const rows = parseCommandCodeUsage({ credits: { monthlyCredits: 0 } }, { totalCost: 0 })
  assert.deepEqual(rows, [
    { label: 'monthly credits', used: 0, limit: 0, remaining: 0, percent: null, resetAt: null },
  ])
})

test('missing credits still return the valid five-hour and weekly windows', () => {
  assert.deepEqual(parseCommandCodeUsage({ windowLimits: billing.windowLimits }), expectedWindows)
})

test('numeric strings and zero window usage are valid, non-positive resets are absent', () => {
  const rows = parseCommandCodeUsage({
    windowLimits: {
      fiveHour: { used: '0', cap: '10', resetAt: 0 },
      weekly: { used: '0', cap: '20', resetAt: -1 },
    },
  })
  assert.deepEqual(rows, [
    { label: '5h limit', used: 0, limit: 10, remaining: 10, percent: 0, resetAt: null },
    { label: 'weekly', used: 0, limit: 20, remaining: 20, percent: 0, resetAt: null },
  ])
})

test('malformed windows do not hide a valid credits row', () => {
  const rows = parseCommandCodeUsage({
    windowLimits: { fiveHour: { used: 2, cap: 0 }, weekly: null },
    credits: { monthlyCredits: '5' },
  }, null)
  assert.deepEqual(rows, [
    { label: 'monthly credits', used: null, limit: null, remaining: 5, percent: null, resetAt: null },
  ])
})

test('missing billing data does not synthesize quota rows from a summary alone', () => {
  for (const body of [undefined, null, {}, []]) {
    assert.deepEqual(parseCommandCodeUsage(body, { totalCost: 40 }, subscription), [])
  }
})
