/**
 * Mistral billing (`api.mistral.ai/v1/billing/budget`) parsing.
 *
 * Mistral publishes no public "how much is left" API, but its own Vibe CLI
 * reads the billing budget endpoint with the ordinary inference key, so the
 * same call works here — no console cookie, no browser session:
 *
 * - `GET /v1/billing/budget` → the month's allowance, per budget:
 *   `{ vibe_budget: { usage_percentage, included?, initial_budget?, currency?,
 *   reset_at, payg_enabled? }, api_budget: { … } }`. `usage_percentage` is a
 *   percentage (0–100); when `initial_budget` is present, spent amount is
 *   `initial_budget × usage_percentage / 100`.
 * - Billing is deprecating `initial_budget` (scheduled for removal on
 *   2027-01-15 under BILL-1927) in favour of `included: boolean`. Following
 *   `mistralai/mistral-vibe` (`vibe/app_server/_billing.py`), `included`
 *   decides whether a budget has an allowance whenever present, falling back
 *   to `initial_budget > 0` for older payloads; when `initial_budget` is
 *   absent, the row falls back to a percentage-scale window (`limit: 100`).
 *
 * Both budgets belong to the **organization**, so every key of one
 * organization reads the same `vibe_budget` and `api_budget`. Since 2026-12-01
 * direct calls to `api.mistral.ai` count against `api_budget`, while Mistral's
 * Vibe harness (or ACP) spends `vibe_budget` (see [yetone/magpie],
 * `internal/provider/mistral_plan.go`). This adapter shows **both** monthly
 * rows (API first) rather than calling `console.mistral.ai/api/vibe/whoami` to
 * pick one, avoiding a console-origin request while keeping both budgets
 * visible.
 *
 * [yetone/magpie]: https://github.com/yetone/magpie/blob/main/internal/provider/mistral_plan.go
 * @module dsh-provider-usage/mistral
 */

import { toNumber, toResetAt, type UsageRow } from './wire.ts'

/** One budget's counter, as the endpoint reports it. */
export interface MistralBudgetDetail {
  /** Percentage consumed (0–100), the endpoint's native unit. */
  usagePercentage: number | null
  /** Whether the plan includes this allowance (supersedes `initial_budget` under BILL-1927). */
  included: boolean | null
  /** Allowance for the period, in `currency` (deprecated; removed 2027-01-15). */
  initialBudget: number | null
  currency: string | null
  resetAt: string | null
  /** Pay-as-you-go spending past the allowance, when the budget says. */
  paygEnabled: boolean | null
}

/** Both budgets of one organization, either possibly absent. */
export interface MistralBudget {
  vibe: MistralBudgetDetail | null
  api: MistralBudgetDetail | null
}

/** Window labels; the API and Vibe allowances are separate months. */
const API_LABEL = 'API · Month'
const VIBE_LABEL = 'Vibe · Month'

function toStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function toBooleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

/**
 * Coerce one `*_budget` block.
 *
 * When `included` is present it is authoritative (`false` means no allowance
 * even if stale fields ride along); otherwise a block with no positive
 * `initial_budget` is "no allowance", not a 0/0 window that reads as exhausted.
 * @param raw - the endpoint's budget object.
 * @returns the normalised block, or null when the block grants nothing.
 */
export function normalizeBudgetDetail(raw: any): MistralBudgetDetail | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const included = toBooleanOrNull(raw.included)
  const rawBudget = toNumber(raw.initial_budget)
  const initialBudget = rawBudget !== null && rawBudget > 0 ? rawBudget : null
  const hasAllowance = included !== null ? included : initialBudget !== null
  if (!hasAllowance) return null
  return {
    usagePercentage: toNumber(raw.usage_percentage),
    included,
    initialBudget,
    currency: toStringOrNull(raw.currency),
    resetAt: toResetAt(raw.reset_at),
    paygEnabled: toBooleanOrNull(raw.payg_enabled),
  }
}

/**
 * Read both budgets out of a `/v1/billing/budget` body.
 * @param payload - the parsed JSON body.
 * @returns the two blocks, each null when the organization has no allowance.
 */
export function parseMistralBudget(payload: any): MistralBudget {
  return {
    vibe: normalizeBudgetDetail(payload?.vibe_budget),
    api: normalizeBudgetDetail(payload?.api_budget),
  }
}

/**
 * Build the panel row for one budget block.
 *
 * When `initialBudget` is present, `used`/`limit`/`remaining` stay in the
 * budget's currency alongside the endpoint's authoritative percentage. Once
 * `initial_budget` is omitted (BILL-1927), the row falls back to a percentage
 * window (`limit: 100`) so the panel still renders percentages and progress
 * bars instead of switching to its monetary `limit === null` branch.
 * @param detail - the normalised block.
 * @param label - the window label.
 * @returns the usage row.
 */
export function budgetRow(detail: MistralBudgetDetail, label: string): UsageRow {
  // The endpoint's percentage is authoritative; clamp only for the bar.
  const rawPercent = detail.usagePercentage !== null && Number.isFinite(detail.usagePercentage) ? detail.usagePercentage : 0
  const percent = Math.max(0, rawPercent)
  const clampedPercent = Math.min(100, percent)
  if (detail.initialBudget !== null && Number.isFinite(detail.initialBudget) && detail.initialBudget > 0) {
    const limit = detail.initialBudget
    const used = Math.round(limit * percent) / 100
    return {
      label,
      used,
      limit,
      remaining: Math.max(0, Math.round((limit - used) * 100) / 100),
      percent: clampedPercent,
      resetAt: detail.resetAt,
    }
  }
  return {
    label,
    used: percent,
    limit: 100,
    remaining: Math.max(0, 100 - percent),
    percent: clampedPercent,
    resetAt: detail.resetAt,
  }
}

/**
 * Turn a `/v1/billing/budget` body into panel rows.
 *
 * Order is API then Vibe — API first because direct inference requests spend
 * `api_budget`, with the organization's Vibe allowance alongside it.
 * @param budgetBody - the `/v1/billing/budget` JSON.
 * @returns the usage rows (empty when neither budget has an allowance).
 */
export function parseMistralUsage(budgetBody: any): UsageRow[] {
  const budget = parseMistralBudget(budgetBody)
  const rows: UsageRow[] = []
  if (budget.api !== null) rows.push(budgetRow(budget.api, API_LABEL))
  if (budget.vibe !== null) rows.push(budgetRow(budget.vibe, VIBE_LABEL))
  return rows
}
