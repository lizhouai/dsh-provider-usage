/** Regression coverage for z.ai / GLM Coding Plan quota shapes. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseZaiUsage } from '../src/zai.ts'

const payload = (...limits) => ({ code: 200, success: true, data: { limits } })
const window = (type, unit, number, percentage, nextResetTime) => ({ type, unit, number, percentage, nextResetTime })

test('CREDIT_LIMIT unit 6 maps to the weekly sentinel for both number=1 and number=7', () => {
  assert.deepEqual(parseZaiUsage(payload(window('CREDIT_LIMIT', 6, 1, 20, 1793491200000))), [{
    label: 'weekly', used: 20, limit: 100, remaining: 80, percent: 20,
    resetAt: '2026-11-01T00:00:00.000Z',
  }])
  assert.deepEqual(parseZaiUsage(payload(window('CREDIT_LIMIT', 6, 7, 35, 1793491200000))), [{
    label: 'weekly', used: 35, limit: 100, remaining: 65, percent: 35,
    resetAt: '2026-11-01T00:00:00.000Z',
  }])
})

test('a weekly window resetting before the five-hour window cannot swap their labels', () => {
  const rows = parseZaiUsage(payload(
    window('CREDIT_LIMIT', 6, 1, 25, 1793401200000),
    window('TOKENS_LIMIT', 3, 5, 10, 1793402200000),
  ))
  assert.deepEqual(rows.map(({ label, percent }) => [label, percent]), [['5h limit', 10], ['weekly', 25]])
})

test('unit 3 without number defaults to 5h limit, and explicit hour spans are preserved', () => {
  const rows = parseZaiUsage(payload(
    { type: 'CREDIT_LIMIT', unit: 3, percentage: 16, nextResetTime: 1793401200000 },
    { type: 'CREDIT_LIMIT', unit: 6, percentage: 4, nextResetTime: 1793491200000 },
  ))
  assert.deepEqual(rows.map(({ label, percent }) => [label, percent]), [['5h limit', 16], ['weekly', 4]])

  const custom = parseZaiUsage(payload(
    window('CREDIT_LIMIT', '3', '12', '40', 1793401200000),
    window('TOKENS_LIMIT', '3', '168', '30', 1793491200000),
  ))
  assert.deepEqual(custom.map(({ label, percent }) => [label, percent]), [['weekly', 30], ['12h limit', 40]])
})

test('CREDIT_LIMIT payloads without a success flag parse cleanly when code is 200', () => {
  const rows = parseZaiUsage({
    code: 200,
    msg: 'Operation successful',
    data: {
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 2000, currentValue: 1400, remaining: 600, percentage: 70, nextResetTime: 1788190030671 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 10000, currentValue: 7500, remaining: 2500, percentage: 75, nextResetTime: 1788344675994 },
      ],
    },
  })
  assert.deepEqual(rows.map(({ label, percent }) => [label, percent]), [['5h limit', 70], ['weekly', 75]])
})

test('legacy windows without period metadata retain reset-ordered fallback labels', () => {
  const rows = parseZaiUsage(payload(
    { type: 'TOKENS_LIMIT', percentage: 30, nextResetTime: 1793491200000 },
    { type: 'TOKENS_LIMIT', percentage: 10, nextResetTime: 1793401200000 },
    { type: 'CREDIT_LIMIT', percentage: 50 },
  ))
  assert.deepEqual(rows.map(({ label, percent }) => [label, percent]), [
    ['5h limit', 10], ['weekly', 30], ['limit 3', 50],
  ])
})

test('mixed explicit and unclassified windows avoid duplicate weekly or 5h labels', () => {
  const rows = parseZaiUsage(payload(
    window('CREDIT_LIMIT', 6, 1, 40, 1793401200000),
    { type: 'TOKENS_LIMIT', percentage: 15, nextResetTime: 1793402200000 },
  ))
  assert.deepEqual(rows.map(({ label, percent }) => [label, percent]), [['5h limit', 15], ['weekly', 40]])
})

test('non-positive number or unsupported unit falls back to legacy reset-ordered labels', () => {
  const rows = parseZaiUsage(payload(
    window('CREDIT_LIMIT', 3, 0, 10, 1793401200000),
    window('CREDIT_LIMIT', 3, -1, 20, 1793402200000),
    window('CREDIT_LIMIT', 99, 1, 30, 1793403200000),
    window('CREDIT_LIMIT', 6, 0, 40, 1793404200000),
  ))
  assert.deepEqual(rows.map((row) => row.label), ['5h limit', 'weekly', 'limit 3', 'limit 4'])
})

test('both quota types are retained (case-insensitively), while MCP and unknown entries are ignored', () => {
  const rows = parseZaiUsage(payload(
    window('TIME_LIMIT', 5, 1, 99, 1793400200000),
    window('MCP_LIMIT', 6, 1, 88, 1793400200000),
    null,
    window('UNKNOWN_LIMIT', 3, 1, 90, 1793400200000),
    window('tokens_limit', 3, 5, 0, 1793401200000),
    window('credit_limit', 6, 1, 20, 1793491200000),
  ))
  assert.deepEqual(rows.map(({ label, percent }) => [label, percent]), [['5h limit', 0], ['weekly', 20]])
})

test('unparseable percentages are skipped and non-positive reset timestamps yield null', () => {
  const rows = parseZaiUsage(payload(
    window('TOKENS_LIMIT', 3, 5, '', 1793401200000),
    window('CREDIT_LIMIT', 6, 1, 'not-a-number', 1793491200000),
    window('CREDIT_LIMIT', 3, 5, 0, 0),
    window('CREDIT_LIMIT', 6, 1, 12, -1),
  ))
  assert.deepEqual(rows, [
    { label: '5h limit', used: 0, limit: 100, remaining: 100, percent: 0, resetAt: null },
    { label: 'weekly', used: 12, limit: 100, remaining: 88, percent: 12, resetAt: null },
  ])
})

test('missing quota containers produce no rows', () => {
  for (const body of [undefined, null, {}, { data: {} }, { data: { limits: {} } }]) {
    assert.deepEqual(parseZaiUsage(body), [])
  }
})

test('business-level failures via success:false or non-200 code surface their error message', () => {
  assert.throws(() => parseZaiUsage({ success: false, msg: 'expired key' }), /expired key/)
  assert.throws(() => parseZaiUsage({ success: false, message: 'not allowed' }), /not allowed/)
  assert.throws(() => parseZaiUsage({ success: false }), /z\.ai quota query failed/)
  assert.throws(() => parseZaiUsage({ code: 1000, msg: 'Authentication failed' }), /Authentication failed/)
  assert.throws(() => parseZaiUsage({ code: 1000 }), /code 1000/)
})

test('sorting quota rows does not reorder the response limits array', () => {
  const body = payload(
    window('CREDIT_LIMIT', 6, 1, 20, 1793401200000),
    window('TOKENS_LIMIT', 3, 5, 10, 1793402200000),
  )
  const original = structuredClone(body)
  parseZaiUsage(body)
  assert.deepEqual(body, original)
})
