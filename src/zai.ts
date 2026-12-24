/**
 * z.ai / GLM Coding Plan quota parsing (`GET {origin}/api/monitor/usage/quota/limit`).
 *
 * Token-based (`TOKENS_LIMIT`) and credit-based (`CREDIT_LIMIT`) coding plans
 * share the same percentage-based view (`percentage` is the authoritative used
 * share). Explicit `unit` metadata wins over reset-time ordering, because a
 * weekly window can legitimately reset before the rolling 5-hour window near
 * the end of a week:
 *
 * - `unit === 3` → hour-based rolling window (typically `number === 5` → `5h limit`,
 *   or omitted `number` → `5h limit`; `168` → `weekly`; other positive spans → `${n}h limit`)
 * - `unit === 6` → weekly window (`weekly`; anchored on `unit` because live
 *   responses report both `number: 1` and `number: 7` on bigmodel.cn / api.z.ai)
 * - `TIME_LIMIT` (e.g. `unit === 5`, monthly MCP/tool quota) is ignored.
 *
 * Legacy payloads without recognised period metadata fall back to reset-ordered
 * labels (`5h limit`, `weekly`, `limit N`).
 * @module dsh-provider-usage/zai
 */
import { orderUsageRows, toNumber, toResetAt, type UsageRow } from './wire.ts'

function toPositiveResetAt(value: unknown): string | null {
  const numeric = toNumber(value)
  if (numeric !== null) return numeric > 0 ? toResetAt(numeric) : null
  return typeof value === 'string' && value.trim() !== '' ? toResetAt(value) : null
}

function isQuotaLimitEntry(item: any): boolean {
  if (item === null || typeof item !== 'object') return false
  if (typeof item.type !== 'string') return false
  const type = item.type.toUpperCase()
  return type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT'
}

function explicitWindowLabel(item: any): string | null {
  const unit = toNumber(item?.unit)
  const hasNumber = item?.number !== undefined && item?.number !== null
  const span = hasNumber ? toNumber(item.number) : null
  if (hasNumber && (span === null || span <= 0)) return null
  if (unit === 3) {
    if (span === null) return '5h limit'
    return span === 168 ? 'weekly' : `${span}h limit`
  }
  if (unit === 6) return 'weekly'
  return null
}

export function parseZaiUsage(body: any): UsageRow[] {
  const code = toNumber(body?.code)
  const badCode = code !== null && code !== 200 && code !== 0
  if (body?.success === false || badCode) {
    const fallback = badCode ? `z.ai quota query failed (code ${code})` : 'z.ai quota query failed'
    throw new Error(String(body?.msg ?? body?.message ?? fallback))
  }
  const limits: any[] = Array.isArray(body?.data?.limits) ? body.data.limits : []
  const validEntries = limits
    .filter(isQuotaLimitEntry)
    .sort((a, b) => (toNumber(a?.nextResetTime) ?? Infinity) - (toNumber(b?.nextResetTime) ?? Infinity))
    .map((item) => {
      const percent = toNumber(item?.percentage)
      if (percent === null) return null
      return { item, percent, label: explicitWindowLabel(item) }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)

  // Reserve explicit labels before handing out legacy fallback slots so a mixed
  // payload never assigns a duplicate `weekly` or `5h limit` label.
  const usedLabels = new Set(validEntries.map((entry) => entry.label).filter((label): label is string => label !== null))
  let fallbackSlot = 0
  const nextFallbackLabel = (): string => {
    if (!usedLabels.has('5h limit')) {
      usedLabels.add('5h limit')
      fallbackSlot = Math.max(fallbackSlot, 1)
      return '5h limit'
    }
    if (!usedLabels.has('weekly')) {
      usedLabels.add('weekly')
      fallbackSlot = Math.max(fallbackSlot, 2)
      return 'weekly'
    }
    fallbackSlot = Math.max(fallbackSlot + 1, usedLabels.size + 1)
    const label = `limit ${fallbackSlot}`
    usedLabels.add(label)
    return label
  }

  const rows: UsageRow[] = validEntries.map(({ item, percent, label }) => ({
    label: label ?? nextFallbackLabel(),
    used: percent,
    limit: 100,
    remaining: 100 - percent,
    percent,
    resetAt: toPositiveResetAt(item?.nextResetTime),
  }))
  return orderUsageRows(rows)
}
