import { readFileSync } from 'node:fs'

const [file] = process.argv.slice(2)
if (file === undefined) {
  console.error('usage: tools-replay.mjs <cache-guard.jsonl>')
  process.exit(2)
}

const parsed = readFileSync(file, 'utf8')
  .replace(/^\uFEFF/, '')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line.replace(/^\uFEFF/, '')))

/**
 * Split the file into request records and anything else.
 *
 * A request record reports `promptChars`; a tool-drift row carries `drift` and
 * no prompt size. Both kinds can land in one file when `toolDriftFile` points
 * at `logFile`, and counting them together would invent a `tools` bucket out of
 * rows that are not requests at all.
 *
 * A row with neither marker is kept as a request when it at least looks like one
 * (`kind` or `chars` present), so an older or partial record still contributes
 * instead of silently disappearing from the totals.
 */
function isForeignRecord(row) {
  if (row === null || typeof row !== 'object') return true
  if (row.drift !== undefined) return true
  if (typeof row.promptChars === 'number') return false
  return row.kind === undefined && row.chars === undefined
}
const rows = parsed.filter((row) => !isForeignRecord(row))
const foreign = parsed.filter(isForeignRecord)

// v1 records carry no `kind`; derive the closest label so old and new logs sit
// in one table instead of vanishing into `undefined`.
function kindOf(row) {
  if (typeof row.kind === 'string') return row.kind
  if (row.changed === null || row.changed === undefined) return 'same(v1)'
  return `${row.changed}(v1)`
}

/**
 * Detect a recorded `append` whose history shrank.
 *
 * An append keeps the previous history whole, so a smaller history proves the
 * record was compared against a different conversation. Builds before the
 * `session` field existed could not tell conversations apart, so this is a
 * trustworthy inconsistency signal for those rows and a real defect for new
 * ones that do carry a session fingerprint.
 */
function contradictsAppend(previous, row) {
  if (row.kind !== 'append') return false
  const before = previous?.chars?.history
  const after = row.chars?.history
  if (typeof before !== 'number' || typeof after !== 'number') return false
  return before > 50000 && after < before * 0.7
}

/**
 * Group records into the sequences they were actually compared in.
 *
 * The plugin compares each request against the last prompt it sent in that same
 * conversation, and concurrent conversations interleave in the log. Walking
 * adjacent rows therefore pairs A's request with B's, misses a real contradiction
 * whenever another conversation lands between two of A's records, and only
 * catches the ones that happen to be neighbours.
 *
 * Records without a session fingerprint all fall in one bucket: an older build
 * could not tell conversations apart, so its rows are only comparable in file
 * order — which is exactly what that bucket preserves.
 */
function groupByConversation(records) {
  const groups = new Map()
  for (const row of records) {
    const key = row.session ?? '(no session)'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups.values()]
}

const contradictions = []
for (const sequence of groupByConversation(rows)) {
  for (let index = 1; index < sequence.length; index += 1) {
    const previous = sequence[index - 1]
    const row = sequence[index]
    if (contradictsAppend(previous, row)) contradictions.push({ previous, row })
  }
}
const contradictionRows = new Set(contradictions.map((item) => item.row))

function billedInputOf(row) {
  const read = Number(row.usage?.cacheReadTokens ?? 0)
  const uncached = Number(row.usage?.inputTokens ?? 0)
  const write = Number(row.usage?.cacheWriteTokens ?? 0)
  return read + uncached + write
}

/**
 * An estimate is unusable when the record contradicts itself or was written
 * under a schema whose meaning no longer matches. Only the estimate is dropped;
 * the row still counts in the classification tables, because a `kind` label is
 * not affected by how its waste was computed.
 *
 * Three generations of the log exist:
 *   1. v1 — segment digests only, no `kind`, no `newChars`
 *   2. v2 with `kind` but no `newChars` — appended messages were billed as waste
 *   3. v2 with `newChars` — only a broken prefix counts as waste
 */
function estimateRejectReason(row) {
  const estimate = row.estInvalidTokens
  if (typeof estimate !== 'number') return undefined
  if (row.kind === 'first') return 'first row cannot estimate waste'
  const billed = billedInputOf(row)
  if (billed > 0 && estimate > billed) return `estimate ${estimate} exceeds billed input ${billed}`
  if (typeof row.promptChars === 'number' && estimate > row.promptChars * 10) {
    return `estimate ${estimate} implausible for ${row.promptChars} chars`
  }
  // Appends in a pre-newChars build charged their new messages as waste.
  if (row.kind === 'append' && !('newChars' in row)) {
    return 'append from a build that billed new messages as waste'
  }
  return undefined
}

const rejected = []
for (const row of rows) {
  const reason = estimateRejectReason(row)
  if (reason !== undefined) rejected.push({ row, reason })
}
const rowsWithUnusableEstimate = new Set(rejected.map((item) => item.row))

const kinds = new Map()
for (const row of rows) kinds.set(kindOf(row), (kinds.get(kindOf(row)) ?? 0) + 1)

console.log(`请求记录: ${rows.length}  浪费估算可用: ${rows.length - rejected.length}  估算已剔除: ${rejected.length}`)
if (foreign.length > 0) {
  const withDrift = foreign.filter((row) => row !== null && typeof row === 'object' && row.drift !== undefined)
  console.log(`另有 ${foreign.length} 条非请求记录已跳过（其中 ${withDrift.length} 条为工具漂移），它们不参与分类与合计。`)
}

console.log('\nkind 分布:')
console.log(`  ${'kind'.padEnd(16)} ${'条数'.padStart(6)} ${'有用量'.padStart(7)}  平均命中`)
for (const [kind, count] of [...kinds].sort((left, right) => right[1] - left[1])) {
  const withUsage = rows.filter((row) => kindOf(row) === kind && row.hitRate !== undefined && row.cacheDataMissing !== true)
  const avg = withUsage.length === 0
    ? 'n/a'
    : `${((withUsage.reduce((total, row) => total + row.hitRate, 0) / withUsage.length) * 100).toFixed(2)}%`
  console.log(`  ${String(kind).padEnd(16)} ${String(count).padStart(6)} ${String(withUsage.length).padStart(7)}  ${avg}`)
}

// Requests the provider served without cache accounting. Their hitRate reads 0
// because the counter is absent, not because the prefix was rebuilt; averaging
// them in would blame a healthy prefix for a routing decision.
const noCacheData = rows.filter((row) => row.cacheDataMissing === true)
if (noCacheData.length > 0) {
  const spent = noCacheData.reduce((total, row) => total + (row.usage?.inputTokens ?? 0), 0)
  console.log(`\n⚠ 无缓存计费数据: ${noCacheData.length} 条（provider 报了用量但没有 cacheReadTokens）`)
  console.log(`  消耗 ${spent.toLocaleString()} tok，全部按未缓存计费。`)
  console.log('  典型原因：负载均衡把请求路由到了不开缓存的实例，或免费档不计缓存。')
  const byModel = new Map()
  for (const row of noCacheData) {
    const k = `${row.provider}/${row.model}`
    byModel.set(k, (byModel.get(k) ?? 0) + 1)
  }
  for (const [k, n] of [...byModel].sort((l, r) => r[1] - l[1])) {
    console.log(`    ${k}: ${n} 条`)
  }
  console.log('  这些行不计入命中率平均，也不计入浪费合计——前缀本身没有被打破。')
}

console.log('\n各类是否自洽（低命中应集中在 rewrite/system，高命中应在 append/same）:')
for (const kind of kinds.keys()) {
  const withUsage = rows.filter((row) => kindOf(row) === kind && row.hitRate !== undefined && row.cacheDataMissing !== true)
  if (withUsage.length === 0) {
    console.log(`  ${kind.padEnd(14)} 无用量样本`)
    continue
  }
  const low = withUsage.filter((row) => row.hitRate < 0.8).length
  const avg = (withUsage.reduce((total, row) => total + row.hitRate, 0) / withUsage.length) * 100
  console.log(`  ${kind.padEnd(14)} n=${String(withUsage.length).padStart(4)}  平均 ${avg.toFixed(1)}%  低于80%的 ${low} 条 (${((low / withUsage.length) * 100).toFixed(1)}%)`)
}

const suspicious = rows.filter((row) => kindOf(row) === 'append' && row.hitRate !== undefined && row.hitRate < 0.5 && row.cacheDataMissing !== true)
console.log(`\nappend 但命中率<50% 的异常条数: ${suspicious.length}`)
for (const row of suspicious.slice(0, 5)) {
  console.log(`  ${row.at} ${row.model} hit=${(row.hitRate * 100).toFixed(1)}% reuse=${row.reuseChars} invalid=${row.invalidChars} prompt=${row.promptChars}`)
}

const estimated = rows.filter((row) => typeof row.estInvalidTokens === 'number' && !rowsWithUnusableEstimate.has(row) && !contradictionRows.has(row))
const wasted = estimated.filter((row) => row.estInvalidTokens > 0)
const totalWaste = wasted.reduce((total, row) => total + row.estInvalidTokens, 0)
const totalNew = rows.reduce((total, row) => total + (typeof row.estNewTokens === 'number' ? row.estNewTokens : 0), 0)
console.log(`\n真浪费（prefix 该命中却被打断）: ${wasted.length} 条有非零估算, 合计约 ${totalWaste.toLocaleString()} tok`)
if (wasted.length === 0) {
  console.log('  没有发现被打断的前缀——当前日志里的估算全部来自健康请求。')
}
const healthy = estimated.filter((row) => row.estInvalidTokens === 0)
console.log(`  另有 ${healthy.length} 条健康请求的浪费估算为 0（append/same），不计入合计。`)
console.log(`新增开销（首次进入上下文，本来就无法命中）: 合计约 ${totalNew.toLocaleString()} tok`)

if (contradictions.length > 0) {
  console.log(`\n自相矛盾的记录: ${contradictions.length} 条（记为 append 但历史变短，不参与浪费合计）`)
  console.log('  历史变短不可能是追加，说明该记录比对的是另一个会话的基线。')
  const withSession = contradictions.filter((item) => item.row.session !== undefined).length
  if (withSession > 0) {
    console.log(`  其中 ${withSession} 条带有 session 指纹——这些是新版本仍会产生的真实缺陷。`)
  } else {
    console.log('  全部来自没有 session 指纹的旧记录；新版本已记录 session 前缀，可避免此类错配。')
  }
  for (const item of contradictions.slice(0, 3)) {
    console.log(`    ${item.row.at}  ${item.previous.chars.history.toLocaleString()} -> ${item.row.chars.history.toLocaleString()}  session=${item.row.session ?? '(无)'}`)
  }
}

if (rejected.length > 0) {
  console.log(`\n浪费估算已剔除 ${rejected.length} 条（分类仍计入上表）:`)
  const byReason = new Map()
  for (const { reason } of rejected) byReason.set(reason, (byReason.get(reason) ?? 0) + 1)
  for (const [reason, count] of [...byReason].sort((left, right) => right[1] - left[1])) {
    const sum = rejected
      .filter((item) => item.reason === reason)
      .reduce((total, item) => total + (typeof item.row.estInvalidTokens === 'number' ? item.row.estInvalidTokens : 0), 0)
    console.log(`  ${String(count).padStart(4)} 条  约 ${sum.toLocaleString().padStart(10)} tok  ${reason}`)
  }
  console.log('  明细（最多 5 条）:')
  for (const { row, reason } of rejected.slice(0, 5)) {
    console.log(`    ${row.at ?? '(no timestamp)'} kind=${kindOf(row)} est=${row.estInvalidTokens} billed=${billedInputOf(row)} — ${reason}`)
  }
  console.log('  注：剔除的是数值不可信的估算，不是请求没花钱。分类统计未受影响。')
}
