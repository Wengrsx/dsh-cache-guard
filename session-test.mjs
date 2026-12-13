// Audit the session-fingerprint feature and the summariser's use of it.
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
  const dir = mkdtempSync(join(tmpdir(), 'cg-a4-'))
  process.env.DSH_HOME = dir
  const handlers = {}
  const ctx = {
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => { delete handlers[e] } },
    logger: { debug() {} },
  }
  ctx.handlers = handlers
  apply(ctx, { enabled: true, logFile: join(dir, 'l.jsonl'), sessionSalt: 's', ...config })
  const file = join(dir, 'l.jsonl')
  const read = () => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []
  return { ctx, handlers, read }
}

const USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 90 }
async function* one() { yield { type: 'usage', usage: USAGE } }
const S = (t) => ({ role: 'system', content: [{ type: 'text', text: t }] })
const U = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
const req = (m, e) => ({ provider: 'p', model: 'm', reasoningEffort: 'high', messages: m, tools: [], sessionId: 's', ...e })
async function send(h, o) {
  const before = h.read().length
  for await (const _ of h.ctx.handlers['llm/stream'](o, one)) { /* drain */ }
  const all = h.read()
  return all.length > before ? all.at(-1) : undefined
}

console.log('=== A. session 指纹的稳定性与区分度 ===')
{
  const h = harness()
  const r1 = await send(h, req([S('S'), U('a')], { sessionId: 'alpha' }))
  const r2 = await send(h, req([S('S'), U('a')], { sessionId: 'beta' }))
  const r3 = await send(h, req([S('S'), U('a')], { sessionId: 'alpha' }))
  check('不同会话指纹不同', r1.session !== r2.session, { a: r1.session, b: r2.session })
  check('同一会话指纹稳定', r1.session === r3.session, { a: r1.session, c: r3.session })
  check('指纹长度 8', String(r1.session).length === 8, r1.session)
}

console.log('\n=== B. recordSessionId=false 时不产生字段 ===')
{
  const h = harness({ recordSessionId: false })
  const r = await send(h, req([S('S'), U('a')]))
  check('无 session 字段', r.session === undefined, r.session)
  check('JSON 里也不出现该键', !JSON.stringify(r).includes('"session"'), Object.keys(r).join(','))
}

console.log('\n=== C. sessionSalt 变化会改变指纹 ===')
{
  const h1 = harness({ sessionSalt: 'salt-a' })
  const h2 = harness({ sessionSalt: 'salt-b' })
  const r1 = await send(h1, req([S('S'), U('a')], { sessionId: 'same' }))
  const r2 = await send(h2, req([S('S'), U('a')], { sessionId: 'same' }))
  check('不同盐产生不同指纹', r1.session !== r2.session, { a: r1.session, b: r2.session })
}

console.log('\n=== D. 缺 sessionId 时的行为 ===')
{
  const h = harness()
  const r = await send(h, { provider: 'p', model: 'm', reasoningEffort: 'high', messages: [S('S'), U('a')], tools: [] })
  check('缺 sessionId 仍记录', r !== undefined, r?.kind)
  check('归入 anonymous 的指纹', typeof r.session === 'string' && r.session.length === 8, r.session)
}

console.log('\n=== E. 汇总器：并发交错时是否漏检矛盾 ===')
{
  // 构造日志：A 会话的短历史夹在 B 会话的长历史之间
  const rows = [
    { at: 't1', session: 'aaaaaaa1', kind: 'append', chars: { system: 100, tools: 50, history: 900000 }, promptChars: 900150, usage: USAGE, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    { at: 't2', session: 'bbbbbbb2', kind: 'append', chars: { system: 100, tools: 50, history: 800000 }, promptChars: 800150, usage: USAGE, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    // 这是 A 会话真正的下一条：历史从 900000 掉到 50000，矛盾，但时间上不相邻
    { at: 't3', session: 'aaaaaaa1', kind: 'append', chars: { system: 100, tools: 50, history: 50000 }, promptChars: 50150, usage: USAGE, hitRate: 0.5, newChars: 0, invalidChars: 50000 },
  ]
  const dir = mkdtempSync(join(tmpdir(), 'cg-e-'))
  const f = join(dir, 'x.jsonl')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  const { execFileSync } = await import('node:child_process')
  const out = execFileSync(process.execPath, ['D:\\deepseek工作区\\cache-guard\\tools-replay.mjs', f], { encoding: 'utf8' })
  const detected = out.includes('自相矛盾的记录')
  check('并发交错时仍能检出矛盾（按 session 分组）', detected, out.split('\n').filter((l) => l.includes('矛盾')))
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
