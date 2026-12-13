// Semantic invariants that the existing suites do not assert directly.
import { apply } from './index.js'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

function harness(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cg-inv-'))
  process.env.DSH_HOME = dir
  const handlers = {}
  const ctx = {
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => { delete handlers[e] } },
    logger: { debug() {} },
  }
  ctx.handlers = handlers
  apply(ctx, { enabled: true, logFile: join(dir, 'p.jsonl'), sessionSalt: 's', ...config })
  const file = join(dir, 'p.jsonl')
  const read = () => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []
  return { ctx, handlers, read }
}

const USAGE = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }
async function* one() { yield { type: 'usage', usage: USAGE } }
const req = (m, extra) => ({ provider: 'p', model: 'm', reasoningEffort: 'high', messages: m, tools: [], sessionId: 's', ...extra })
const S = (t) => ({ role: 'system', content: [{ type: 'text', text: t }] })
const U = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })

async function send(h, options) {
  const before = h.read().length
  for await (const _ of h.ctx.handlers['llm/stream'](options, one)) { /* drain */ }
  const all = h.read()
  return all.length > before ? all.at(-1) : undefined
}

// Every record where a measurement exists must satisfy these two identities.
function assertInvariants(label, row) {
  if (typeof row.reuseChars === 'number' && typeof row.invalidChars === 'number' && typeof row.newChars === 'number') {
    const sum = row.reuseChars + row.invalidChars + row.newChars
    check(`${label}: reuse+invalid+new == promptChars`, sum === row.promptChars, {
      reuse: row.reuseChars, invalid: row.invalidChars, new: row.newChars, sum, prompt: row.promptChars,
    })
    check(`${label}: 无负数字段`, row.reuseChars >= 0 && row.invalidChars >= 0 && row.newChars >= 0, {
      reuse: row.reuseChars, invalid: row.invalidChars, new: row.newChars,
    })
  }
  const segSum = row.chars.system + row.chars.tools + row.chars.history
  check(`${label}: 段字符之和 == promptChars`, segSum === row.promptChars, { segSum, prompt: row.promptChars })
  if (typeof row.estInvalidTokens === 'number') {
    check(`${label}: estInvalidTokens 未超过 promptChars`, row.estInvalidTokens <= row.promptChars, row.estInvalidTokens)
  }
}

console.log('=== 量纲守恒：逐场景验证 ===')
{
  const h = harness()
  const scenarios = [
    ['首次', req([S('S'), U('a')])],
    ['相同', req([S('S'), U('a')])],
    ['追加', req([S('S'), U('a'), U('b')])],
    ['再追加', req([S('S'), U('a'), U('b'), U('c')])],
    ['改写尾部', req([S('S'), U('a'), U('b'), U('X')])],
    ['截断', req([S('S'), U('a')])],
    ['system 变', req([S('S2'), U('a')])],
    ['tools 变', req([S('S2'), U('a')], { tools: [{ name: 't', parameters: {} }] })],
    ['tools 再变', req([S('S2'), U('a')], { tools: [{ name: 't', parameters: { x: 1 } }] })],
    ['空历史', req([S('S2')])],
  ]
  for (const [label, options] of scenarios) {
    const row = await send(h, options)
    assertInvariants(label, row)
  }
}

console.log('\n=== kind 与 divergeAt 的一致性 ===')
{
  const h = harness()
  // 先建立基线，否则第一次请求只能是 first
  await send(h, req([S('S'), U('a')], { tools: [{ name: 't', parameters: {} }] }))
  const cases = [
    ['same 应为 null', req([S('S'), U('a')], { tools: [{ name: 't', parameters: {} }] }), 'same', null],
    ['append 应为 2', req([S('S'), U('a'), U('b')], { tools: [{ name: 't', parameters: {} }] }), 'append', 2],
    // S9 是全新 system，服务商侧从未见过这段前缀，事实就是全量未命中
    ['新 system 应为 first', req([S('S9'), U('a')], { tools: [{ name: 't', parameters: {} }] }), 'first', null],
    // 同 system、同历史、tools 变化
    ['tools 应为 1', req([S('S9'), U('a')], { tools: [{ name: 't', parameters: { x: 1 } }] }), 'tools', 1],
  ]
  for (const [label, options, kind, at] of cases) {
    const row = await send(h, options)
    check(label, row.kind === kind && row.divergeAt === at, { kind: row.kind, at: row.divergeAt })
  }
}

console.log('\n=== system 改写（历史与已有 lane 相同）应报 system ===')
{
  const h = harness()
  await send(h, req([S('BASE'), U('a'), U('b')]))
  // DSH 真的改写 system、历史不变
  const row = await send(h, req([S('BASE plus a rule'), U('a'), U('b')]))
  check('histor 相同、system 变化 => system', row.kind === 'system', row.kind)
  check('分叉点为 0', row.divergeAt === 0, row.divergeAt)
  check('整段前缀计入浪费', row.invalidChars === row.promptChars, { invalid: row.invalidChars, prompt: row.promptChars })
}

console.log('\n=== hitRate 的边界 ===')
{
  const h = harness()
  // 全命中
  const full = harness()
  async function* fullHit() { yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 500 } } }
  for await (const _ of full.ctx.handlers['llm/stream'](req([U('a')]), fullHit)) { /* drain */ }
  check('全命中 hitRate=1', full.read()[0].hitRate === 1, full.read()[0].hitRate)
  check('全命中 estInvalidTokens 有值或 0', full.read()[0].estInvalidTokens === undefined || full.read()[0].estInvalidTokens === 0, full.read()[0].estInvalidTokens)

  const none = harness()
  async function* noHit() { yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 5, cacheReadTokens: 0 } } }
  for await (const _ of none.ctx.handlers['llm/stream'](req([U('a')]), noHit)) { /* drain */ }
  check('零命中 hitRate=0', none.read()[0].hitRate === 0, none.read()[0].hitRate)

  const neg = harness()
  async function* negative() { yield { type: 'usage', usage: { inputTokens: -10, outputTokens: 5, cacheReadTokens: 500 } } }
  for await (const _ of neg.ctx.handlers['llm/stream'](req([U('a')]), negative)) { /* drain */ }
  const r = neg.read()[0]
  check('负 uncached 不产生越界 hitRate', r.hitRate === undefined || (r.hitRate >= 0 && r.hitRate <= 1), r.hitRate)

  const nan = harness()
  async function* nanUsage() { yield { type: 'usage', usage: { inputTokens: NaN, outputTokens: 5, cacheReadTokens: NaN } } }
  for await (const _ of nan.ctx.handlers['llm/stream'](req([U('a')]), nanUsage)) { /* drain */ }
  const n = nan.read()[0]
  check('NaN 用量不产出 NaN hitRate', n.hitRate === undefined || !Number.isNaN(n.hitRate), n.hitRate)
  check('NaN 用量不产出 NaN 估算', n.estInvalidTokens === undefined || !Number.isNaN(n.estInvalidTokens), n.estInvalidTokens)
}

console.log('\n=== 多次 usage chunk 只取一次（不重复计）===')
{
  const h = harness()
  async function* two() {
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 } }
  }
  for await (const _ of h.ctx.handlers['llm/stream'](req([U('a')]), two)) { /* drain */ }
  const rows = h.read()
  check('两个 usage chunk 只写一条记录', rows.length === 1, rows.length)
  check('hitRate 未被覆盖成怪值', rows[0].hitRate === 0.9, rows[0].hitRate)
}

console.log('\n=== estNewTokens 只在 append 时非零 ===')
{
  const h = harness()
  await send(h, req([S('S'), U('a')]))
  const append = await send(h, req([S('S'), U('a'), U('b')]))
  check('append 的 estNewTokens > 0 或 undefined', append.estNewTokens === undefined || append.estNewTokens >= 0, append.estNewTokens)
  const same = await send(h, req([S('S'), U('a'), U('b')]))
  check('same 的 newChars == 0', same.newChars === 0, same.newChars)
  const rewrite = await send(h, req([S('S'), U('a'), U('X')]))
  check('rewrite 的 newChars == 0', rewrite.newChars === 0, rewrite.newChars)
}

console.log('\n=== Config 校验：非法值应被拒绝 ===')
{
  const bad = [
    ['负数 lane 上限', { maxLanesPerSession: -1 }],
    ['零 TTL', { laneTtlMinutes: 0 }],
    ['小数 lane 上限', { maxLanesPerSession: 1.5 }],
  ]
  for (const [label, cfg] of bad) {
    let threw = false
    try { apply({ effect: (f) => f(), on: () => () => {}, logger: {} }, { enabled: true, ...cfg }) } catch { threw = true }
    check(`拒绝${label}`, threw === true, threw)
  }
  let okThrew = false
  try { apply({ effect: (f) => f(), on: () => () => {}, logger: {} }, { enabled: true }) } catch { okThrew = true }
  check('空配置可接受（走默认）', okThrew === false, okThrew)
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
