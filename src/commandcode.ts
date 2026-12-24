/**
 * Command Code (`api.commandcode.ai`) billing and quota parsing.
 *
 * Uses the same `/alpha` endpoints the Command Code CLI reads for `/usage`:
 *
 * - `GET /alpha/billing/credits` → remaining credit balances
 *   (`credits.{monthlyCredits,purchasedCredits,freeCredits}`) and rolling rate-
 *   limit windows (`windowLimits.{fiveHour,weekly}`, occasionally nested under
 *   `credits.windowLimits`). `resetAt` arrives as Unix epoch ms (seconds and
 *   ISO-8601 strings are also accepted).
 * - `GET /alpha/billing/subscriptions` (optional) → `{ success?, data: {
 *   planId, status, currentPeriodStart, currentPeriodEnd } }` for the billing-
 *   period bounds.
 * - `GET /alpha/usage/summary?since=<currentPeriodStart>` (optional) → current-
 *   period billed spend (`totalCost`, with fallback to `totalMonthlyCredits` /
 *   `totalCredits`). Only queried when `currentPeriodStart` is known, because
 *   calling `/alpha/usage/summary` without `since` returns lifetime spend.
 *
 * Kept separate from the host service so optional responses can be tested
 * without loading Cordis.
 * @module dsh-provider-usage/commandcode
 */
import { orderUsageRows, toNumber, toResetAt, type UsageRow } from './wire.ts'

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toPositiveResetAt(value: unknown): string | null {
  const numeric = toNumber(value)
  if (numeric !== null) return numeric > 0 ? toResetAt(numeric) : null
  return typeof value === 'string' && value.trim() !== '' ? toResetAt(value) : null
}

/** Whether a `/alpha/billing/credits` response carries a monthly subscription pool. */
export function hasCommandCodeMonthlyCredits(body: any): boolean {
  return isRecord(body) && isRecord(body.credits) && toNumber(body.credits.monthlyCredits) !== null
}

/**
 * Extract active billing-period bounds from `/alpha/billing/subscriptions`.
 *
 * Returns nulls when the response is absent, unsuccessful (`success: false`
 * can arrive inside HTTP 200), or belongs to a canceled / expired subscription.
 */
export function parseCommandCodeSubscription(body: any): { periodStart: string | null; periodEnd: string | null } {
  if (!isRecord(body) || body.success === false || !isRecord(body.data)) {
    return { periodStart: null, periodEnd: null }
  }
  const status = typeof body.data.status === 'string' ? body.data.status.trim().toLowerCase() : ''
  if (status === 'canceled' || status === 'incomplete_expired') {
    return { periodStart: null, periodEnd: null }
  }
  return {
    periodStart: toPositiveResetAt(body.data.currentPeriodStart),
    periodEnd: toPositiveResetAt(body.data.currentPeriodEnd),
  }
}

function readSummaryUsed(summary: any): number | null {
  if (!isRecord(summary)) return null
  const value = toNumber(summary.totalCost) ?? toNumber(summary.totalMonthlyCredits) ?? toNumber(summary.totalCredits)
  return value !== null && value >= 0 ? value : null
}

export function parseCommandCodeUsage(body: any, summary?: any, subscription?: any): UsageRow[] {
  if (!isRecord(body)) return []
  const rows: UsageRow[] = []
  const credits = isRecord(body.credits) ? body.credits : null
  const rawWindows = isRecord(body.windowLimits)
    ? body.windowLimits
    : isRecord(credits?.windowLimits)
      ? credits.windowLimits
      : null

  if (rawWindows !== null && rawWindows.limited !== false) {
    const windowRow = (label: string, win: any) => {
      if (!isRecord(win)) return
      const used = toNumber(win.used)
      const cap = toNumber(win.cap)
      if (used === null || cap === null || cap <= 0) return
      rows.push({
        label,
        used,
        limit: cap,
        remaining: cap - used,
        percent: Math.min(100, Math.max(0, (used / cap) * 100)),
        resetAt: toPositiveResetAt(win.resetAt),
      })
    }
    windowRow('5h limit', rawWindows.fiveHour)
    windowRow('weekly', rawWindows.weekly)
  }

  if (credits !== null) {
    const monthly = toNumber(credits.monthlyCredits)
    const purchased = toNumber(credits.purchasedCredits)
    const free = toNumber(credits.freeCredits)
    if (monthly !== null || purchased !== null || free !== null) {
      const remaining = Math.max(0, monthly ?? 0) + Math.max(0, purchased ?? 0) + Math.max(0, free ?? 0)
      if (monthly !== null) {
        // Reconstruct the billing-period grant from remaining + period spend
        // when the optional summary succeeded; otherwise report the remaining
        // balance alone without fabricating a 0% used bar.
        const usedPeriod = readSummaryUsed(summary)
        const total = usedPeriod !== null ? usedPeriod + remaining : null
        const { periodEnd } = parseCommandCodeSubscription(subscription)
        rows.push({
          label: 'monthly credits',
          used: usedPeriod,
          limit: total,
          remaining,
          percent: total !== null && total > 0 && usedPeriod !== null ? Math.min(100, Math.max(0, (usedPeriod / total) * 100)) : null,
          resetAt: periodEnd,
        })
      } else {
        // Pure pay-as-you-go / extra credits without a monthly subscription pool:
        // use the panel's `credits` label so balance thresholds apply.
        rows.push({
          label: 'credits',
          used: null,
          limit: null,
          remaining,
          percent: null,
          resetAt: null,
        })
      }
    }
  }
  return orderUsageRows(rows)
}
